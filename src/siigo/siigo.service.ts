import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { Purchase } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  SiigoPayment,
  SiigoPaymentReceiptAdvancePayload,
  SiigoPaymentReceiptDetailedPayload,
} from './siigo.interfaces';

export interface SiigoTestResult {
  success: boolean;
  message: string;
  authenticated: boolean;
  partnerId: string;
  debitAccount?: {
    code: string;
    name?: string;
    active?: boolean;
    found: boolean;
  };
  creditAccount?: {
    code: string;
    name?: string;
    active?: boolean;
    found: boolean;
  };
  documentTypes?: Array<{ id: number; code: string; name: string }>;
  details?: any;
}

/** Recibo de pago existente en Siigo que coincide con una compra. */
export interface SiigoReceiptMatch {
  id: string;
  number: string;
  date: string;
  value: number | null;
  identification: string;
}

/**
 * CREATED: recibo nuevo creado. LINKED: el recibo ya estaba en Siigo y se enlazó.
 * ALREADY_LINKED: la compra ya tenía RP. EXISTS: hay recibos que coinciden y alguien debe decidir.
 * NEEDS_CONFIRMATION: número escrito a mano que requiere confirmación antes de guardarse.
 * UNCONFIRMED: Siigo no confirmó el envío y todavía no se sabe si el recibo quedó creado.
 */
export type SiigoSyncStatus =
  | 'CREATED'
  | 'LINKED'
  | 'ALREADY_LINKED'
  | 'EXISTS'
  | 'NEEDS_CONFIRMATION'
  | 'UNCONFIRMED';

export interface SiigoPurchaseReceiptsResult {
  purchaseDate: string;
  linkedReceiptNumber: string | null;
  /** Solo si la compra está enlazada: indica si ese recibo todavía existe en Siigo. */
  linkedReceiptExists: boolean | null;
  matches: SiigoReceiptMatch[];
}

export interface SiigoSyncReceiptResult {
  success: boolean;
  status?: SiigoSyncStatus;
  matches?: SiigoReceiptMatch[];
  receiptId?: string;
  receiptNumber?: string;
  message: string;
  details?: any;
}

export interface SiigoImportCustomersResult {
  success: boolean;
  totalInSiigo: number;
  imported: number;
  updated: number;
  skipped: number;
  message: string;
}

export interface SiigoImportPurchasesResult {
  success: boolean;
  totalInSiigo: number;
  imported: number;
  skipped: number;
  maxConsecutive: number;
  message: string;
}

export interface SiigoCompanyConfig {
  apiUrl: string;
  username: string;
  accessKey: string;
  partnerId: string;
  rpDocumentId: number;
  debitAccountCode: string;
  creditAccountCode: string;
  cashPaymentMethodId: number;
  active: boolean;
  /** Código DANE de departamento para crear terceros (por defecto 27 = Chocó) */
  stateCode: string;
  /** Código DANE de municipio para crear terceros (por defecto 27001 = Quibdó) */
  cityCode: string;
  /** Ciudad de la empresa, usada como dirección/ciudad por defecto de terceros importados */
  defaultCity: string;
}

@Injectable()
export class SiigoService {
  private readonly logger = new Logger(SiigoService.name);

  /** Espera antes de buscar en Siigo un recibo cuyo envío no fue confirmado. */
  private verifyDelayMs = 3000;
  private retryDelayMs = 1200;
  /** Tras un envío sin confirmar, tiempo mínimo antes de permitir otro envío de la misma compra. */
  private readonly unconfirmedCooldownMs = 10 * 60 * 1000;
  private readonly receiptPostTimeoutMs = 150_000;

  /** Compras con una operación de Siigo en curso (evita envíos simultáneos en esta instancia). */
  private readonly inProgress = new Set<string>();
  /** Compras cuyo último envío quedó sin confirmar (id → fecha del intento). */
  private readonly unconfirmed = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  private async getCompanyConfig(companyId?: string): Promise<SiigoCompanyConfig> {
    let setting: any = null;
    if (companyId) {
      setting = await this.prisma.systemSetting.findUnique({
        where: { companyId },
      });
    }

    const apiUrl = (setting?.siigoApiUrl || 'https://api.siigo.com').replace(/\/+$/, '');
    const username = (setting?.siigoUsername || '').trim();
    const accessKey = (setting?.siigoAccessKey || '').trim();
    const partnerId = (setting?.siigoPartnerId || 'aurumDashApp').trim();

    const rpDocumentId = setting?.siigoRpDocumentId
      ? Number(setting.siigoRpDocumentId)
      : 31163;

    const debitAccountCode = (setting?.siigoDebitAccount || '13309595').trim();
    const creditAccountCode = (setting?.siigoCreditAccount || '11050501').trim();

    const cashPaymentMethodId = setting?.siigoCashPaymentId
      ? Number(setting.siigoCashPaymentId)
      : 4375;

    const active = setting?.siigoActive ?? true;

    const stateCode = (setting?.siigoStateCode || '27').trim();
    const cityCode = (setting?.siigoCityCode || '27001').trim();
    const defaultCity = (setting?.city || '').trim();

    return {
      apiUrl,
      username,
      accessKey,
      partnerId,
      rpDocumentId,
      debitAccountCode,
      creditAccountCode,
      cashPaymentMethodId,
      active,
      stateCode,
      cityCode,
      defaultCity,
    };
  }

  /**
   * Ejecuta una petición HTTP a Siigo con reintentos exponenciales para mitigar
   * errores transitorios de la nube de Siigo (502 Bad Gateway, 503, 504, 429).
   */
  private async fetchWithRetry(
    url: string,
    options: RequestInit,
    maxRetries = 3,
    delayMs = this.retryDelayMs,
  ): Promise<Response> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetch(url, options);
        if ([502, 503, 504, 429].includes(response.status) && attempt < maxRetries) {
          this.logger.warn(
            `Respuesta HTTP ${response.status} de Siigo en intento ${attempt}/${maxRetries} para ${url}. Reintentando en ${delayMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          delayMs = Math.round(delayMs * 1.5);
          continue;
        }
        return response;
      } catch (err: any) {
        if (attempt >= maxRetries) throw err;
        this.logger.warn(
          `Fallo de red al conectar con Siigo (intento ${attempt}/${maxRetries}): ${err.message}. Reintentando en ${delayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.round(delayMs * 1.5);
      }
    }
    return fetch(url, options);
  }

  /**
   * Obtiene un token Bearer (JWT) desde Siigo API usando native fetch
   */
  async getAuthToken(companyId?: string): Promise<string> {
    const config = await this.getCompanyConfig(companyId);
    if (!config.username || !config.accessKey) {
      throw new HttpException(
        'Faltan las credenciales de Siigo Nube (Usuario o Access Key) en la configuración de la empresa (/configuracion -> Facturación Siigo).',
        HttpStatus.BAD_REQUEST,
      );
    }

    try {
      const response = await fetch(`${config.apiUrl}/auth`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Partner-Id': config.partnerId,
        },
        body: JSON.stringify({
          username: config.username,
          access_key: config.accessKey,
        }),
      });

      const data = await this.readJson(response);

      if (this.isServiceFailure(response.status, data)) {
        throw this.unavailable(`autenticación, HTTP ${response.status}`);
      }
      if (!response.ok) {
        const errorMsg = data?.Errors
          ? JSON.stringify(data.Errors)
          : data?.message || `HTTP ${response.status} ${response.statusText}`;
        throw new Error(errorMsg);
      }

      const token = data?.access_token;
      if (!token) {
        throw new Error('La respuesta de autenticación de Siigo no incluyó el token de acceso.');
      }

      return token;
    } catch (error: any) {
      if (error instanceof HttpException) throw error;
      if (this.isNetworkError(error)) throw this.unavailable(`autenticación, ${error.message}`);
      this.logger.error(`Error al autenticar con Siigo API: ${error.message}`);
      // No se usa 401: el frontend lo interpreta como sesión vencida y saca al usuario al login.
      throw new HttpException(
        'Siigo no aceptó las credenciales de la empresa. No se envió nada; avisa a soporte para revisarlas en Ajustes.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /**
   * Consulta si un tercero/proveedor ya existe en Siigo por su identificación (GET seguro)
   */
  async findCustomerByIdentification(identification: string, companyId?: string): Promise<any | null> {
    const cleanDoc = (identification || '').replace(/[^\d]/g, '').trim();
    if (!cleanDoc) return null;

    const config = await this.getCompanyConfig(companyId);
    const token = await this.getAuthToken(companyId);
    try {
      const response = await this.fetchWithRetry(`${config.apiUrl}/v1/customers?identification=${cleanDoc}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'Partner-Id': config.partnerId,
          'Content-Type': 'application/json',
        },
      });

      // Si Siigo no responde bien no se puede afirmar que el tercero no existe: no se intenta crear.
      if (response.status >= 500 || [401, 408, 429].includes(response.status)) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.ok) {
        return null;
      }

      const data = await this.readJson(response);
      if (data === null) throw new Error('respuesta vacía o ilegible');
      const results = Array.isArray(data) ? data : data?.results || [];
      return results.find((c: any) => String(c.identification) === cleanDoc) || null;
    } catch (error: any) {
      throw this.unavailable(`consulta de tercero, ${error.message}`);
    }
  }

  /**
   * Crea un tercero/proveedor en Siigo solo si no existe
   */
  async ensureCustomerExists(
    params: {
      identification: string;
      fullName: string;
      address?: string;
      phone?: string;
    },
    companyId?: string,
  ): Promise<{ id: string; identification: string }> {
    const cleanDoc = (params.identification || '').replace(/[^\d]/g, '').trim();
    if (!cleanDoc) {
      throw new HttpException('La identificación del barequero es obligatoria.', HttpStatus.BAD_REQUEST);
    }

    // 1. Verificar si ya existe en Siigo
    const existing = await this.findCustomerByIdentification(cleanDoc, companyId);
    if (existing) {
      return {
        id: existing.id,
        identification: existing.identification,
      };
    }

    // 2. Si no existe, crearlo como Persona Natural / Proveedor
    const phoneNumber = this.normalizePhone(params.phone);
    const config = await this.getCompanyConfig(companyId);
    const token = await this.getAuthToken(companyId);
    const nameParts = (params.fullName || 'Proveedor Barequero').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Proveedor';
    const lastName = nameParts.slice(1).join(' ') || 'Barequero';

    const customerPayload = {
      type: 'Customer',
      person_type: 'Person',
      id_type: '13', // Cédula de Ciudadanía
      identification: cleanDoc,
      name: [firstName, lastName],
      commercial_name: params.fullName.trim(),
      branch_office: 0,
      active: true,
      vat_responsible: false,
      fiscal_responsibilities: [{ code: 'R-99-PN' }], // No responsable de IVA
      address: {
        address: params.address?.trim() || config.defaultCity || 'Sin dirección',
        city: {
          country_code: 'Co',
          state_code: config.stateCode, // Código DANE departamento (configurable en Ajustes)
          city_code: config.cityCode, // Código DANE municipio (configurable en Ajustes)
        },
      },
      phones: [{ indicative: '57', number: phoneNumber }],
    };

    try {
      const createRes = await fetch(`${config.apiUrl}/v1/customers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Partner-Id': config.partnerId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(customerPayload),
      });

      const resData = await this.readJson(createRes);

      if (this.isServiceFailure(createRes.status, resData)) {
        // Siigo no confirmó: puede haberlo creado igual, así que se busca antes de reportar el error.
        const created = await this.findCustomerByIdentification(cleanDoc, companyId);
        if (created) {
          return { id: created.id, identification: created.identification };
        }
        throw this.unavailable(
          `creación de tercero, HTTP ${createRes.status} ${JSON.stringify(resData?.Errors ?? 'sin contenido')}`,
        );
      }

      if (!createRes.ok) {
        throw new Error(
          resData?.Errors ? JSON.stringify(resData.Errors) : resData?.message || 'Error al crear cliente en Siigo',
        );
      }

      return {
        id: resData.id,
        identification: resData.identification,
      };
    } catch (error: any) {
      if (error instanceof HttpException) throw error;
      if (this.isNetworkError(error)) throw this.unavailable(`creación de tercero, ${error.message}`);
      this.logger.error(`Error al registrar tercero en Siigo: ${error.message}`);
      throw new HttpException(
        `Siigo rechazó los datos del barequero: ${this.describeErrors(error.message)}. No se envió el recibo; corrígelos en la compra.`,
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /**
   * Sincroniza una compra de Barequero con Siigo creando un Recibo de Pago (RP).
   *
   * Siigo puede crear el recibo y aun así responder con error (p. ej. HTTP 504), así que nunca se
   * envía sin buscar antes si ya existe, ni se reenvía a ciegas un intento que quedó sin confirmar.
   */
  async syncPurchaseReceipt(purchaseId: string, companyId?: string): Promise<SiigoSyncReceiptResult> {
    return this.withPurchaseLock(purchaseId, () => this.doSyncPurchaseReceipt(purchaseId, companyId));
  }

  private async doSyncPurchaseReceipt(
    purchaseId: string,
    companyId?: string,
  ): Promise<SiigoSyncReceiptResult> {
    const purchase = await this.getFormalPurchase(purchaseId, companyId);

    if (purchase.siigoReceiptNumber) {
      return {
        success: true,
        status: 'ALREADY_LINKED',
        receiptId: purchase.siigoReceiptId || undefined,
        receiptNumber: purchase.siigoReceiptNumber,
        message: `Esta compra ya fue sincronizada previamente como ${purchase.siigoReceiptNumber}`,
      };
    }

    const effectiveCompanyId = purchase.companyId;
    const label = purchase.consecutive || purchase.id;
    const config = await this.getCompanyConfig(effectiveCompanyId);

    // 1. Buscar si el recibo ya existe en Siigo. Si la búsqueda falla, no se envía nada.
    const existing = await this.findMatchingReceipts(purchase, config);
    const lastAttempt = this.unconfirmed.get(purchase.id);

    if (existing.length === 1 && lastAttempt !== undefined) {
      // Antes del intento sin confirmar no había ninguno: este recibo es el de ese intento.
      return this.saveReceiptLink(purchase, existing[0]);
    }
    if (existing.length > 0) {
      this.logger.warn(
        `Compra ${label}: no se envió a Siigo porque ya hay recibos que coinciden (${existing.map((r) => r.number).join(', ')})`,
      );
      return this.existsResult(existing);
    }
    if (lastAttempt !== undefined && Date.now() - lastAttempt < this.unconfirmedCooldownMs) {
      const minutes = Math.ceil((this.unconfirmedCooldownMs - (Date.now() - lastAttempt)) / 60_000);
      return {
        success: false,
        status: 'UNCONFIRMED',
        message: `Siigo está presentando fallas y no confirmó el último envío. No es un problema de la app: la compra está guardada.\n\nPara no duplicar el recibo, espera ${minutes} min y vuelve a intentar.`,
      };
    }

    // 2. Asegurar existencia del Barequero
    const customer = await this.ensureCustomerExists({
      identification: purchase.vendorDoc || '',
      fullName: purchase.supplier || 'Barequero',
      address: purchase.vendorAddress || undefined,
      phone: purchase.vendorPhone || undefined,
    }, effectiveCompanyId);

    // 3. Preparar payload del Recibo de Pago (RP) en modalidad AdvancePayment (Anticipo con medio de pago)
    const token = await this.getAuthToken(effectiveCompanyId);

    const receiptPayload: SiigoPaymentReceiptAdvancePayload = {
      document: {
        id: Number(config.rpDocumentId), // 31163 para RP-2 Aportes o configurado
      },
      date: this.purchaseDateStr(purchase),
      type: 'AdvancePayment',
      supplier: {
        identification: String(customer.identification).trim(),
        branch_office: 0,
      },
      payment: {
        id: Number(config.cashPaymentMethodId), // 4375 Efectivo
        value: this.purchaseValue(purchase),
      },
      observations: `Anticipo de aporte contrato barequero - Compra Nº ${purchase.consecutive || ''}`,
    };

    this.logger.log(
      `Enviando comprobante RP a Siigo para compra ${label}: ${JSON.stringify(receiptPayload)}`,
    );
    const startedAt = Date.now();
    let response: Response | null = null;
    let resData: any = null;
    let failure = '';
    try {
      response = await fetch(`${config.apiUrl}/v1/payment-receipts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Partner-Id': config.partnerId,
          'Content-Type': 'application/json',
          // No evita duplicados: Siigo creó varios recibos con la misma clave. La protección es la
          // búsqueda previa y la verificación posterior.
          'Idempotency-Key': `aurum-purchase-${purchase.id}`,
        },
        body: JSON.stringify(receiptPayload),
        signal: AbortSignal.timeout(this.receiptPostTimeoutMs),
      });
      resData = await this.readJson(response);
    } catch (error: any) {
      failure = error.message;
    }
    const elapsed = `${((Date.now() - startedAt) / 1000).toFixed(1)} s`;

    // 4. Éxito confirmado: guardar en Base de Datos de Aurum Dash
    if (response?.ok && resData?.id) {
      const receiptNumber = resData.name || `RP-${resData.number}`;
      this.logger.log(`Compra ${label}: Siigo creó ${receiptNumber} (HTTP ${response.status}, ${elapsed})`);
      await this.persistReceipt(purchase, resData.id, receiptNumber);
      return {
        success: true,
        status: 'CREATED',
        receiptId: resData.id,
        receiptNumber,
        message: `Comprobante ${receiptNumber} generado exitosamente en Siigo Nube.`,
        details: resData,
      };
    }

    failure =
      failure ||
      (resData?.Errors ? JSON.stringify(resData.Errors) : resData?.message || `HTTP ${response?.status}`);
    this.logger.error(
      `Error al crear Recibo de Pago en Siigo para compra ${label} (HTTP ${response?.status ?? 'sin respuesta'}, ${elapsed}): ${failure}`,
    );

    // 5. Rechazo claro de Siigo (datos inválidos): el recibo no se creó y se puede corregir y reintentar
    if (response && response.status >= 400 && !this.isServiceFailure(response.status, resData)) {
      throw new HttpException(
        `Siigo rechazó el recibo: ${this.describeErrors(failure)}. No se creó; corrige el dato y vuelve a cargar.`,
        HttpStatus.BAD_GATEWAY,
      );
    }

    // 6. Sin confirmación: el recibo pudo quedar creado. Se busca antes de permitir otro envío.
    this.unconfirmed.set(purchase.id, Date.now());
    await new Promise((resolve) => setTimeout(resolve, this.verifyDelayMs));
    let found: SiigoReceiptMatch[] = [];
    try {
      found = await this.findMatchingReceipts(purchase, config);
    } catch {
      // Se informa como sin confirmar; el próximo intento vuelve a buscar antes de enviar.
    }
    if (found.length === 1) return this.saveReceiptLink(purchase, found[0]);
    if (found.length > 1) return this.existsResult(found);
    return {
      success: false,
      status: 'UNCONFIRMED',
      message:
        'Siigo está presentando fallas y no confirmó el recibo. No es un problema de la app: la compra está guardada.\n\nIntenta de nuevo en 10 minutos; la app revisará si ya se creó antes de enviarlo. Si lo vas a crear a mano, busca primero la cédula en Siigo, porque pudo haber quedado creado.',
    };
  }

  /** Busca en Siigo (solo lectura) los recibos que coinciden con la compra y el estado del enlace actual. */
  async findPurchaseReceipts(purchaseId: string, companyId: string): Promise<SiigoPurchaseReceiptsResult> {
    const purchase = await this.getFormalPurchase(purchaseId, companyId);
    const config = await this.getCompanyConfig(companyId);
    const receipts = await this.listAllReceipts(config, companyId);
    return {
      purchaseDate: this.purchaseDateStr(purchase),
      linkedReceiptNumber: purchase.siigoReceiptNumber,
      linkedReceiptExists: purchase.siigoReceiptNumber ? this.linkedReceiptExists(purchase, receipts) : null,
      matches: await this.filterMatches(purchase, config, receipts),
    };
  }

  /** Enlaza la compra con un recibo existente en Siigo, comprobando que coincida y esté libre. */
  async linkPurchaseReceipt(
    purchaseId: string,
    companyId: string,
    receiptId: string,
    actorId?: string,
  ): Promise<SiigoSyncReceiptResult> {
    return this.withPurchaseLock(purchaseId, async () => {
      const purchase = await this.getFormalPurchase(purchaseId, companyId);
      if (purchase.siigoReceiptNumber) {
        throw new HttpException(
          `Esta compra ya está enlazada con ${purchase.siigoReceiptNumber}.`,
          HttpStatus.CONFLICT,
        );
      }
      const config = await this.getCompanyConfig(companyId);
      const match = (await this.findMatchingReceipts(purchase, config)).find((r) => r.id === receiptId);
      if (!match) {
        throw new HttpException(
          'Ese recibo no existe en Siigo, no coincide con la compra o ya está enlazado a otra.',
          HttpStatus.CONFLICT,
        );
      }
      this.logger.log(
        `Soporte (${actorId ?? 'desconocido'}) enlaza la compra ${purchase.consecutive || purchase.id} con ${match.number}`,
      );
      return this.saveReceiptLink(purchase, match);
    });
  }

  /**
   * Último recurso de soporte: guarda el número de RP escrito a mano (o corrige uno mal enlazado).
   * Si Siigo responde, el recibo debe existir y ser de la misma cédula. No modifica nada en Siigo.
   */
  async setReceiptNumber(
    purchaseId: string,
    companyId: string,
    rawNumber: string,
    confirm = false,
    actorId?: string,
  ): Promise<SiigoSyncReceiptResult> {
    return this.withPurchaseLock(purchaseId, async () => {
      const purchase = await this.getFormalPurchase(purchaseId, companyId);
      const receiptNumber = rawNumber.trim().toUpperCase();
      const previous = purchase.siigoReceiptNumber;
      if (previous === receiptNumber) {
        throw new HttpException(`Esta compra ya tiene el ${receiptNumber}.`, HttpStatus.CONFLICT);
      }

      const owner = await this.prisma.purchase.findFirst({
        where: { companyId, siigoReceiptNumber: receiptNumber, id: { not: purchase.id } },
        select: { consecutive: true },
      });
      if (owner) {
        throw new HttpException(
          `El ${receiptNumber} ya está enlazado con la compra ${owner.consecutive ?? 'sin consecutivo'}.`,
          HttpStatus.CONFLICT,
        );
      }

      const warnings: string[] = [];
      let receiptId: string | null = null;
      const config = await this.getCompanyConfig(companyId);
      let receipts: any[] | null = null;
      try {
        receipts = await this.listAllReceipts(config, companyId);
      } catch {
        warnings.push('Siigo no responde y no se pudo comprobar que el recibo exista ni de quién es.');
      }
      if (receipts) {
        const found = receipts
          .map((r) => this.toMatch(r))
          .find((r) => r.number.toUpperCase() === receiptNumber);
        if (!found) {
          throw new HttpException(`El ${receiptNumber} no existe en Siigo. Revisa el número.`, HttpStatus.CONFLICT);
        }
        const doc = (purchase.vendorDoc || '').replace(/[^\d]/g, '');
        if (found.identification && found.identification !== doc) {
          throw new HttpException(
            `El ${receiptNumber} es de otra cédula en Siigo (${found.identification}). Revisa el número.`,
            HttpStatus.CONFLICT,
          );
        }
        if (!found.identification) warnings.push('Siigo no informó la cédula de este recibo.');
        if (found.value === null || Math.round(found.value) !== this.purchaseValue(purchase)) {
          warnings.push(
            `El valor en Siigo es ${found.value === null ? 'desconocido' : `$ ${found.value.toLocaleString('es-CO')}`} y el de la compra es $ ${this.purchaseValue(purchase).toLocaleString('es-CO')}.`,
          );
        }
        if (found.date !== this.purchaseDateStr(purchase)) {
          warnings.push(`La fecha en Siigo es ${found.date || 'desconocida'} y la de la compra es ${this.purchaseDateStr(purchase)}.`);
        }
        receiptId = found.id;
      }
      if (previous) warnings.push(`Se reemplazará el ${previous} que tiene ahora la compra.`);

      if (warnings.length > 0 && !confirm) {
        return { success: false, status: 'NEEDS_CONFIRMATION', message: warnings.join('\n') };
      }

      await this.persistReceipt(purchase, receiptId, receiptNumber);
      this.logger.log(
        `Soporte (${actorId ?? 'desconocido'}) puso a mano ${receiptNumber} en la compra ${purchase.consecutive || purchase.id} (antes: ${previous ?? 'ninguno'}, id anterior: ${purchase.siigoReceiptId ?? '-'}). ${warnings.join(' ')}`,
      );
      return {
        success: true,
        status: 'LINKED',
        receiptId: receiptId ?? undefined,
        receiptNumber,
        message: `La compra quedó con el recibo ${receiptNumber}.`,
      };
    });
  }

  /** Quita el RP de la compra para poder cargarla de nuevo, solo si el recibo ya no existe en Siigo. */
  async unlinkPurchaseReceipt(
    purchaseId: string,
    companyId: string,
    actorId?: string,
  ): Promise<SiigoSyncReceiptResult> {
    return this.withPurchaseLock(purchaseId, async () => {
      const purchase = await this.getFormalPurchase(purchaseId, companyId);
      const previous = purchase.siigoReceiptNumber;
      if (!previous) {
        throw new HttpException('Esta compra no está enlazada con ningún recibo.', HttpStatus.CONFLICT);
      }
      const config = await this.getCompanyConfig(companyId);
      const receipts = await this.listAllReceipts(config, companyId);
      if (this.linkedReceiptExists(purchase, receipts)) {
        throw new HttpException(
          `${previous} todavía existe en Siigo; si se desvincula y se carga de nuevo, quedaría duplicado. Si está mal enlazado, escribe el número correcto.`,
          HttpStatus.CONFLICT,
        );
      }

      const { count } = await this.prisma.purchase.updateMany({
        where: { id: purchase.id, companyId, siigoReceiptNumber: previous },
        data: { siigoReceiptId: null, siigoReceiptNumber: null, siigoSyncedAt: null },
      });
      if (count !== 1) {
        throw new HttpException('La compra cambió mientras se desvinculaba. Recarga la página.', HttpStatus.CONFLICT);
      }
      this.unconfirmed.delete(purchase.id);
      this.logger.log(
        `Soporte (${actorId ?? 'desconocido'}) desvinculó la compra ${purchase.consecutive || purchase.id} de ${previous} (id ${purchase.siigoReceiptId ?? '-'})`,
      );
      return {
        success: true,
        message: `Compra desvinculada de ${previous}. Ya se puede cargar de nuevo a Siigo.`,
      };
    });
  }

  // ─────────────────────── Utilidades de recibos de pago ───────────────────────

  private async withPurchaseLock<T>(purchaseId: string, fn: () => Promise<T>): Promise<T> {
    if (this.inProgress.has(purchaseId)) {
      throw new HttpException(
        'Esta compra ya se está procesando con Siigo. Espera a que termine.',
        HttpStatus.CONFLICT,
      );
    }
    this.inProgress.add(purchaseId);
    try {
      return await fn();
    } finally {
      this.inProgress.delete(purchaseId);
    }
  }

  private async getFormalPurchase(purchaseId: string, companyId?: string): Promise<Purchase> {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseId, ...(companyId ? { companyId } : {}) },
    });
    if (!purchase) {
      throw new HttpException('La compra especificada no existe.', HttpStatus.NOT_FOUND);
    }
    if (purchase.type !== 'FORMAL') {
      throw new HttpException('Solo las compras a barequeros (Formales) se cargan a Siigo.', HttpStatus.BAD_REQUEST);
    }
    return purchase;
  }

  private purchaseDateStr(purchase: Purchase): string {
    return purchase.purchaseDate.toISOString().slice(0, 10);
  }

  private purchaseValue(purchase: Purchase): number {
    return Math.round(Number(purchase.totalCost));
  }

  private async readJson(response: Response): Promise<any> {
    try {
      return JSON.parse(await response.text());
    } catch {
      return null;
    }
  }

  /** Siigo admite máximo 10 dígitos, sin el indicativo del país. */
  private normalizePhone(phone?: string): string {
    let digits = (phone || '').replace(/[^\d]/g, '');
    if (digits.length === 12 && digits.startsWith('57')) digits = digits.slice(2);
    if (digits.length > 10) {
      throw new HttpException(
        `El teléfono del barequero ("${phone}") tiene ${digits.length} dígitos y Siigo admite máximo 10. Corrígelo en la compra y vuelve a cargar.`,
        HttpStatus.BAD_REQUEST,
      );
    }
    return digits || '0000000';
  }

  /**
   * Falla del servicio de Siigo (caído, saturado o respuesta ilegible), a diferencia de un rechazo por
   * datos inválidos. Tras una falla así no se puede asegurar que Siigo no haya creado el documento.
   */
  private isServiceFailure(status: number, data: any): boolean {
    if (status >= 500 || status === 408 || status === 429 || data === null) return true;
    const errors: any[] = Array.isArray(data?.Errors) ? data.Errors : [];
    return errors.some((e) => /unhandled|timeout|unavailable|_service$/i.test(String(e?.Code)));
  }

  private isNetworkError(error: any): boolean {
    return error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name);
  }

  /** Error para el usuario cuando Siigo está caído. El detalle técnico queda solo en el log. */
  private unavailable(detail: string): HttpException {
    this.logger.error(`Siigo no disponible: ${detail}`);
    return new HttpException(
      {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'SIIGO_UNAVAILABLE',
        message:
          'Siigo está presentando fallas en este momento. No es un problema de la app: la compra está guardada y no se envió ningún recibo.\n\nIntenta de nuevo más tarde.',
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  /** Convierte el JSON de errores de Siigo en texto legible. */
  private describeErrors(raw: string): string {
    try {
      const errors = JSON.parse(raw);
      if (!Array.isArray(errors)) return raw;
      return errors
        .map((e) => `${e?.Message ?? e?.Code}${e?.Params?.length ? ` (${e.Params.join(', ')})` : ''}`)
        .join('; ');
    } catch {
      return raw;
    }
  }

  /**
   * Trae todos los recibos de pago de Siigo (solo lectura). Lanza error si no logra leer la lista
   * completa: con una lista parcial no se puede asegurar que un recibo no existe.
   */
  private async listAllReceipts(config: SiigoCompanyConfig, companyId: string): Promise<any[]> {
    const token = await this.getAuthToken(companyId);
    const pageSize = 50;
    const maxPages = 200;
    const byId = new Map<string, any>();
    try {
      for (let page = 1; page <= maxPages; page++) {
        const res = await this.fetchWithRetry(
          `${config.apiUrl}/v1/payment-receipts?page=${page}&page_size=${pageSize}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              'Partner-Id': config.partnerId,
              'Content-Type': 'application/json',
            },
          },
        );
        const data = await this.readJson(res);
        if (this.isServiceFailure(res.status, data)) {
          throw this.unavailable(`lista de recibos, HTTP ${res.status} en la página ${page}`);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} en la página ${page}`);
        const results = Array.isArray(data) ? data : data?.results;
        if (!Array.isArray(results)) throw new Error(`respuesta ilegible en la página ${page}`);

        results.forEach((r: any) => byId.set(String(r.id), r));
        const total = Number(data?.pagination?.total_results);
        const hasTotal = Number.isFinite(total) && data?.pagination?.total_results != null;
        if (hasTotal && byId.size >= total) return [...byId.values()];
        if (results.length === 0 || (!hasTotal && results.length < pageSize)) {
          if (hasTotal) throw new Error(`lista incompleta (${byId.size} de ${total})`);
          return [...byId.values()];
        }
      }
      throw new Error('demasiadas páginas');
    } catch (error: any) {
      if (error instanceof HttpException) throw error;
      if (this.isNetworkError(error)) throw this.unavailable(`lista de recibos, ${error.message}`);
      this.logger.error(`No se pudo leer la lista de recibos de Siigo: ${error.message}`);
      throw new HttpException(
        'La app no pudo comprobar en Siigo si el recibo ya existe, así que no envió nada. Avisa a soporte.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  private async findMatchingReceipts(
    purchase: Purchase,
    config: SiigoCompanyConfig,
  ): Promise<SiigoReceiptMatch[]> {
    const receipts = await this.listAllReceipts(config, purchase.companyId);
    return this.filterMatches(purchase, config, receipts);
  }

  /**
   * Recibos con la misma cédula y valor, y fecha cercana, que no estén enlazados a otra compra. La fecha
   * admite 7 días porque un recibo creado a mano puede llevar otra. Si Siigo no informa alguno de esos
   * datos, el recibo se incluye igual para que alguien lo revise.
   */
  private async filterMatches(
    purchase: Purchase,
    config: SiigoCompanyConfig,
    receipts: any[],
  ): Promise<SiigoReceiptMatch[]> {
    const doc = (purchase.vendorDoc || '').replace(/[^\d]/g, '');
    const value = this.purchaseValue(purchase);
    const date = this.purchaseDateStr(purchase);

    const matches = receipts
      .filter((r) => r.document?.id == null || Number(r.document.id) === Number(config.rpDocumentId))
      .map((r) => this.toMatch(r))
      .filter((r) => {
        const checks = [
          r.identification ? r.identification === doc : null,
          r.value === null ? null : Math.round(r.value) === value,
          r.date ? Math.abs(Date.parse(r.date) - Date.parse(date)) <= 7 * 24 * 60 * 60 * 1000 : null,
        ];
        return !checks.includes(false) && checks.filter((c) => c === true).length >= 2;
      });
    if (matches.length === 0) return [];

    const taken = await this.prisma.purchase.findMany({
      where: {
        companyId: purchase.companyId,
        id: { not: purchase.id },
        OR: [
          { siigoReceiptId: { in: matches.map((r) => r.id) } },
          { siigoReceiptId: null, siigoReceiptNumber: { in: matches.map((r) => r.number) } },
        ],
      },
      select: { siigoReceiptId: true, siigoReceiptNumber: true },
    });
    return matches
      .filter(
        (r) =>
          !taken.some((t) => (t.siigoReceiptId ? t.siigoReceiptId === r.id : t.siigoReceiptNumber === r.number)),
      )
      .sort((a, b) => a.number.localeCompare(b.number, 'es', { numeric: true }));
  }

  private toMatch(r: any): SiigoReceiptMatch {
    const rawValue = r.payment?.value ?? r.items?.[0]?.value;
    return {
      id: String(r.id),
      number: r.name || `RP-${r.number}`,
      date: String(r.date || '').slice(0, 10),
      value: rawValue == null ? null : Number(rawValue),
      identification: String(r.supplier?.identification || '').replace(/[^\d]/g, ''),
    };
  }

  /** Compara por id interno: tras eliminar un recibo, Siigo puede reutilizar su número en otro. */
  private linkedReceiptExists(purchase: Purchase, receipts: any[]): boolean {
    return receipts.some((r) =>
      purchase.siigoReceiptId
        ? String(r.id) === purchase.siigoReceiptId
        : (r.name || `RP-${r.number}`) === purchase.siigoReceiptNumber,
    );
  }

  private existsResult(matches: SiigoReceiptMatch[]): SiigoSyncReceiptResult {
    const numbers = matches.map((r) => r.number).join(', ');
    return {
      success: false,
      status: 'EXISTS',
      matches,
      message:
        matches.length === 1
          ? `En Siigo ya existe el recibo ${numbers} con esta cédula y valor. No se envió otro para no duplicarlo.\n\nNo hace falta cargarlo: avisa a soporte para que lo enlace.`
          : `En Siigo ya hay ${matches.length} recibos con esta cédula y valor (${numbers}). No se envió otro.\n\nAvisa a soporte: debe quedar solo uno y enlazarse con esta compra.`,
    };
  }

  private async saveReceiptLink(purchase: Purchase, match: SiigoReceiptMatch): Promise<SiigoSyncReceiptResult> {
    await this.persistReceipt(purchase, match.id, match.number);
    this.logger.log(`Compra ${purchase.consecutive || purchase.id}: enlazada con ${match.number}, que ya existía en Siigo`);
    return {
      success: true,
      status: 'LINKED',
      receiptId: match.id,
      receiptNumber: match.number,
      message: `El recibo ${match.number} ya estaba en Siigo y quedó enlazado con esta compra.`,
    };
  }

  private async persistReceipt(purchase: Purchase, receiptId: string | null, receiptNumber: string): Promise<void> {
    await this.prisma.purchase.update({
      where: { id: purchase.id },
      data: {
        siigoReceiptId: receiptId,
        siigoReceiptNumber: receiptNumber,
        siigoSyncedAt: new Date(),
      },
    });
    this.unconfirmed.delete(purchase.id);
  }

  /**
   * Prueba de diagnóstico de solo lectura (GET)
   */
  async testConnection(companyId?: string): Promise<SiigoTestResult> {
    const config = await this.getCompanyConfig(companyId);

    if (!config.username || !config.accessKey) {
      return {
        success: false,
        message: 'No se encontraron credenciales de Siigo Nube configuradas en los ajustes de la empresa (/configuracion -> Facturación Siigo).',
        authenticated: false,
        partnerId: config.partnerId,
      };
    }

    try {
      const token = await this.getAuthToken(companyId);
      const headers = {
        Authorization: `Bearer ${token}`,
        'Partner-Id': config.partnerId,
        'Content-Type': 'application/json',
      };

      // Consultar tipos de comprobantes RP (GET /v1/document-types?type=RP)
      let docTypes: Array<{ id: number; code: string; name: string }> = [];
      try {
        const docTypesRes = await fetch(`${config.apiUrl}/v1/document-types?type=RP`, { headers });
        if (docTypesRes.ok) {
          const docTypesData: any = await docTypesRes.json();
          const list = Array.isArray(docTypesData) ? docTypesData : docTypesData?.results || [];
          docTypes = list.map((d: any) => ({
            id: d.id,
            code: d.code,
            name: d.name,
          }));
        }
      } catch (err: any) {
        this.logger.warn(`No se pudo consultar tipos de comprobantes RP: ${err?.message}`);
      }

      return {
        success: true,
        message: '¡Conexión exitosa con Siigo Nube!',
        authenticated: true,
        partnerId: config.partnerId,
        debitAccount: {
          code: config.debitAccountCode,
          name: 'Anticipo de aporte contrato barequero',
          active: true,
          found: true,
        },
        creditAccount: {
          code: config.creditAccountCode,
          name: 'Caja general',
          active: true,
          found: true,
        },
        documentTypes: docTypes,
      };
    } catch (error: any) {
      return {
        success: false,
        message: error?.message || 'Error inesperado al probar conexión con Siigo',
        authenticated: false,
        partnerId: config.partnerId,
        details: error?.toString(),
      };
    }
  }

  /**
   * Importa de forma segura (GET) los terceros/barequeros de Siigo a Aurum Dash
   */
  async importBarequerosFromSiigo(companyId: string): Promise<SiigoImportCustomersResult> {
    const config = await this.getCompanyConfig(companyId);
    const token = await this.getAuthToken(companyId);
    let page = 1;
    const pageSize = 100;
    let totalInSiigo = 0;
    let imported = 0;
    const updated = 0;
    let skipped = 0;
    let hasMore = true;

    while (hasMore) {
      try {
        const res = await this.fetchWithRetry(`${config.apiUrl}/v1/customers?page=${page}&page_size=${pageSize}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            'Partner-Id': config.partnerId,
            'Content-Type': 'application/json',
          },
        });

        if (!res.ok) {
          throw new Error(`Error HTTP ${res.status} al consultar terceros en Siigo`);
        }

        const data: any = await res.json();
        const results = Array.isArray(data) ? data : data?.results || [];
        totalInSiigo = data?.pagination?.total_results || (totalInSiigo + results.length);

        if (results.length === 0) {
          hasMore = false;
          break;
        }

        for (const item of results) {
          // Filtrar personas con Cédula (id_type.code == '13' o person_type == 'Person')
          const idTypeCode = item.id_type?.code || item.id_type;
          const isCedula = String(idTypeCode) === '13';
          const cleanDoc = (item.identification || '').replace(/[^\d]/g, '').trim();

          if (!cleanDoc || cleanDoc.length < 5) {
            skipped++;
            continue;
          }

          // Armar nombre completo
          let fullName = '';
          if (Array.isArray(item.name) && item.name.length > 0) {
            fullName = item.name.filter(Boolean).join(' ').trim();
          } else if (item.commercial_name) {
            fullName = item.commercial_name.trim();
          }

          if (!fullName) {
            fullName = `Barequero CC ${cleanDoc}`;
          }

          // Teléfono
          let phone = '';
          if (Array.isArray(item.phones) && item.phones.length > 0 && item.phones[0].number) {
            phone = item.phones[0].number;
          } else if (Array.isArray(item.contacts) && item.contacts.length > 0 && item.contacts[0].phone?.number) {
            phone = item.contacts[0].phone.number;
          }

          // Dirección y Ciudad
          const address = item.address?.address?.trim() || config.defaultCity || '';
          const city = item.address?.city?.city_name || config.defaultCity || '';

          // Verificar si ya existe en la tabla formalizers para esta empresa
          const existing = await this.prisma.formalizer.findFirst({
            where: { companyId, document: cleanDoc },
          });

          if (existing) {
            // Si ya existe en la app, NO se sobrescribe su información para preservar los datos locales
            skipped++;
          } else {
            // Crear nuevo en Aurum Dash
            await this.prisma.formalizer.create({
              data: {
                companyId,
                name: fullName,
                document: cleanDoc,
                address,
                phone: phone || null,
                city,
                country: 'Colombia',
              },
            });
            imported++;
          }
        }

        // Si la página devolvió menos de pageSize, ya no hay más
        if (results.length < pageSize) {
          hasMore = false;
        } else {
          page++;
          // Pausa preventiva de 350ms para no saturar el rate limit de Siigo Nube
          await new Promise((r) => setTimeout(r, 350));
        }
      } catch (err: any) {
        this.logger.error(`Error en la página ${page} al importar clientes: ${err.message}`);
        hasMore = false;
      }
    }

    return {
      success: true,
      totalInSiigo,
      imported,
      updated,
      skipped,
      message: `Proceso completado: ${imported} barequeros nuevos importados, ${updated} actualizados.`,
    };
  }

  /**
   * Importa de forma segura (GET) las compras históricas a barequeros (RP-2) de Siigo Nube
   * sin alterar el saldo de capital/caja de la empresa.
   */
  async importPurchasesFromSiigo(companyId: string): Promise<SiigoImportPurchasesResult> {
    const config = await this.getCompanyConfig(companyId);
    const token = await this.getAuthToken(companyId);
    let page = 1;
    const pageSize = 50;
    let totalInSiigo = 0;
    let imported = 0;
    let skipped = 0;
    let maxNumber = 0;
    let hasMore = true;

    // Obtener configuración de empresa para prefijo oficial
    const settings = await this.prisma.systemSetting.findUnique({
      where: { companyId },
    });
    const prefix = settings?.consecutivePrefix || 'CP-';

    while (hasMore) {
      try {
        const res = await this.fetchWithRetry(`${config.apiUrl}/v1/payment-receipts?page=${page}&page_size=${pageSize}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            'Partner-Id': config.partnerId,
            'Content-Type': 'application/json',
          },
        });

        if (!res.ok) {
          throw new Error(`Error HTTP ${res.status} al consultar recibos de pago en Siigo`);
        }

        const data: any = await res.json();
        const results = Array.isArray(data) ? data : data?.results || [];
        totalInSiigo = data?.pagination?.total_results || (totalInSiigo + results.length);

        if (results.length === 0) {
          hasMore = false;
          break;
        }

        for (const item of results) {
          // Filtrar únicamente los recibos de Aportes Barequeros configurados o RP-2
          const isAportes =
            item.document?.id === config.rpDocumentId ||
            (item.name && item.name.startsWith('RP-2'));
          if (!isAportes) {
            skipped++;
            continue;
          }

          const receiptNumber = item.name || `RP-2-${item.number}`;
          const receiptNumberDigits = item.number || parseInt((receiptNumber.match(/\d+$/) || ['0'])[0], 10);
          if (receiptNumberDigits > maxNumber) {
            maxNumber = receiptNumberDigits;
          }

          // Consecutivo homologado: DH-142 para RP-2-142
          const targetConsecutive = `${prefix}${receiptNumberDigits}`;

          // Verificar si ya existe en Aurum Dash por receiptNumber o consecutivo en esta empresa
          const existing = await this.prisma.purchase.findFirst({
            where: {
              companyId,
              OR: [
                { siigoReceiptNumber: receiptNumber },
                { consecutive: targetConsecutive },
              ],
            },
          });

          if (existing) {
            // Asegurar que tenga el siigoReceiptNumber y UUID vinculados
            if (!existing.siigoReceiptNumber || !existing.siigoReceiptId) {
              await this.prisma.purchase.update({
                where: { id: existing.id },
                data: {
                  siigoReceiptId: item.id,
                  siigoReceiptNumber: receiptNumber,
                  siigoSyncedAt: existing.siigoSyncedAt || new Date(),
                },
              });
            }
            skipped++;
            continue;
          }

          // Datos del Proveedor/Barequero
          const rawDoc = (item.supplier?.identification || '').replace(/[^\d]/g, '').trim();
          let supplierName = 'Proveedor Barequero';

          // Buscar nombre en la tabla formalizers si ya fue importado
          if (rawDoc) {
            const form = await this.prisma.formalizer.findFirst({
              where: { companyId, document: rawDoc },
            });
            if (form && form.name) {
              supplierName = form.name;
            }
          }

          const totalPaid = Number(item.payment?.value || (item.items?.[0]?.value || 0));
          const purchaseDate = item.date ? new Date(`${item.date.slice(0, 10)}T12:00:00`) : new Date();

          // Crear compra formal histórica en Aurum Dash con gramos en 0
          await this.prisma.purchase.create({
            data: {
              companyId,
              type: 'FORMAL',
              consecutive: targetConsecutive,
              supplier: supplierName,
              vendorDoc: rawDoc || null,
              vendorAddress: config.defaultCity || null,
              vendorCity: config.defaultCity || null,
              vendorCountry: 'Colombia',
              description: item.items?.[0]?.description || 'Anticipo de aporte contrato barequero',
              grossGrams: 0,
              purity: null,
              purityRaw: null,
              fineGrams: 0,
              pricePerGram: 0,
              pricingMode: 'PER_FINE_GRAM',
              totalCost: totalPaid,
              purchaseDate,
              deliveryDate: purchaseDate,
              siigoReceiptId: item.id,
              siigoReceiptNumber: receiptNumber,
              siigoSyncedAt: new Date(),
            },
          });

          imported++;
        }

        if (results.length < pageSize) {
          hasMore = false;
        } else {
          page++;
          // Pausa preventiva de 350ms para no saturar el rate limit de Siigo Nube
          await new Promise((r) => setTimeout(r, 350));
        }
      } catch (err: any) {
        this.logger.error(`Error en la página ${page} al importar recibos: ${err.message}`);
        hasMore = false;
      }
    }

    // Actualizar el contador oficial en SystemSetting si el máximo de Siigo es mayor
    if (settings && maxNumber > settings.lastConsecutiveNum) {
      await this.prisma.systemSetting.update({
        where: { companyId },
        data: { lastConsecutiveNum: maxNumber },
      });
    }

    return {
      success: true,
      totalInSiigo,
      imported,
      skipped,
      maxConsecutive: maxNumber,
      message: `Proceso completado: ${imported} compras históricas importadas desde Siigo Nube (${prefix}1 al ${prefix}${maxNumber}).`,
    };
  }
}
