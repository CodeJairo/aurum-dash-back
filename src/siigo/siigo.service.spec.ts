import { ForbiddenException, HttpException } from '@nestjs/common';
import { SiigoController } from './siigo.controller';
import { SiigoService } from './siigo.service';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const UNHANDLED = { Status: 500, Errors: [{ Code: 'unhandled_error', Message: 'Unhandled error' }] };

type PostMode = 'ok' | 'creates-then-504' | '504' | 'unhandled' | 'documents_service' | 'invalid' | 'network' | 'empty';

/** Siigo simulado en memoria: ninguna prueba sale a la red. */
class FakeSiigo {
  receipts: any[] = [];
  customers: any[] = [{ id: 'c1', identification: '1077173763' }];
  nextNumber = 322;
  postMode: PostMode = 'ok';
  auth: 'ok' | 'down' | 'rejected' = 'ok';
  listFails = false;
  customerGet: 'ok' | 'fails' = 'ok';
  customerPost: 'ok' | 'creates-empty' | 'empty' = 'ok';
  receiptPosts = 0;
  customerPosts: any[] = [];
  otherWrites: string[] = [];

  add(overrides: any = {}) {
    const number = this.nextNumber++;
    const r = {
      id: `uuid-${number}-${this.receipts.length}-${Math.random()}`,
      name: `RP-2-${number}`,
      number,
      document: { id: 31163 },
      date: '2026-12-22',
      supplier: { identification: '1077173763' },
      payment: { id: 4375, value: 29366400 },
      ...overrides,
    };
    this.receipts.push(r);
    return r;
  }

  fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    if (url.pathname === '/auth') {
      if (this.auth === 'down') return new Response('<html>', { status: 503 });
      if (this.auth === 'rejected') return json({ Errors: [{ Code: 'unauthorized', Message: 'no' }] }, 401);
      return json({ access_token: 't' });
    }

    if (url.pathname === '/v1/customers') {
      if (method === 'GET') {
        if (this.customerGet === 'fails') return new Response('', { status: 503 });
        const id = url.searchParams.get('identification');
        return json({ results: this.customers.filter((c) => c.identification === id) });
      }
      const body = JSON.parse(init.body);
      this.customerPosts.push(body);
      if (this.customerPost === 'empty') return new Response('', { status: 502 });
      this.customers.push({ id: 'new', identification: body.identification });
      return this.customerPost === 'creates-empty'
        ? new Response('', { status: 200 })
        : json({ id: 'new', identification: body.identification }, 201);
    }

    if (url.pathname === '/v1/payment-receipts' && method === 'GET') {
      if (this.listFails) return new Response('', { status: 504 });
      const page = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('page_size'));
      return json({
        pagination: { page, page_size: size, total_results: this.receipts.length },
        results: this.receipts.slice((page - 1) * size, page * size),
      });
    }

    if (url.pathname === '/v1/payment-receipts' && method === 'POST') {
      this.receiptPosts++;
      const b = JSON.parse(init.body);
      const create = () => this.add({ date: b.date, supplier: b.supplier, payment: b.payment });
      switch (this.postMode) {
        case 'ok':
          return json(create(), 201);
        case 'creates-then-504':
          create();
          return json({}, 504);
        case '504':
          return json({}, 504);
        case 'unhandled':
          return json(UNHANDLED, 400);
        case 'documents_service':
          return json({ Errors: [{ Code: 'documents_service', Message: 'currently unavailable' }] }, 400);
        case 'invalid':
          return json({ Errors: [{ Code: 'invalid_date', Message: 'bad date' }] }, 400);
        case 'empty':
          return new Response('', { status: 200 });
        case 'network':
          throw new TypeError('fetch failed');
      }
    }
    this.otherWrites.push(`${method} ${url.pathname}`);
    return new Response('', { status: 404 });
  };
}

const basePurchase = {
  id: 'p314',
  companyId: 'comp-1',
  type: 'FORMAL',
  consecutive: '314',
  supplier: 'Barequero Prueba',
  vendorDoc: '1.077.173.763',
  vendorPhone: '3001234567',
  vendorAddress: null,
  totalCost: 29366400,
  purchaseDate: new Date('2026-12-22T12:00:00-05:00'),
  siigoReceiptId: null as string | null,
  siigoReceiptNumber: null as string | null,
  siigoSyncedAt: null as Date | null,
};

describe('SiigoService: recibos de pago', () => {
  let siigo: FakeSiigo;
  let rows: any[];
  let service: SiigoService;
  const realFetch = global.fetch;
  const row = (id = 'p314') => rows.find((r) => r.id === id);

  beforeEach(() => {
    siigo = new FakeSiigo();
    rows = [{ ...basePurchase }];
    global.fetch = siigo.fetch as any;
    const prisma = {
      systemSetting: {
        findUnique: async () => ({ siigoUsername: 'u', siigoAccessKey: 'k', siigoApiUrl: 'https://siigo.test' }),
      },
      purchase: {
        findFirst: async ({ where }: any) => {
          const r = rows.find(
            (x) =>
              (where.id.not ? x.id !== where.id.not : x.id === where.id) &&
              (!where.companyId || x.companyId === where.companyId) &&
              (!where.siigoReceiptNumber || x.siigoReceiptNumber === where.siigoReceiptNumber),
          );
          return r ? { ...r } : null;
        },
        findMany: async ({ where }: any) =>
          rows.filter(
            (r) =>
              r.companyId === where.companyId &&
              r.id !== where.id.not &&
              (where.OR[0].siigoReceiptId.in.includes(r.siigoReceiptId) ||
                (!r.siigoReceiptId && where.OR[1].siigoReceiptNumber.in.includes(r.siigoReceiptNumber))),
          ),
        update: async ({ where, data }: any) => Object.assign(row(where.id), data),
        updateMany: async ({ where, data }: any) => {
          const r = rows.find((x) => x.id === where.id && x.siigoReceiptNumber === where.siigoReceiptNumber);
          if (r) Object.assign(r, data);
          return { count: r ? 1 : 0 };
        },
      },
    };
    service = new SiigoService(prisma as any);
    (service as any).verifyDelayMs = 0;
    (service as any).retryDelayMs = 0;
    for (const m of ['log', 'warn', 'error']) jest.spyOn((service as any).logger, m).mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  const sync = () => service.syncPurchaseReceipt('p314', 'comp-1');

  it('envía y guarda el número que asigna Siigo', async () => {
    const res = await sync();
    expect(res).toMatchObject({ success: true, status: 'CREATED', receiptNumber: 'RP-2-322' });
    expect(row().siigoReceiptNumber).toBe('RP-2-322');
    expect((await sync()).status).toBe('ALREADY_LINKED');
    expect(siigo.receiptPosts).toBe(1);
  });

  it('si Siigo crea el recibo pero responde 504, lo encuentra y lo enlaza sin reenviar', async () => {
    siigo.postMode = 'creates-then-504';
    const res = await sync();
    expect(res).toMatchObject({ success: true, status: 'LINKED', receiptNumber: 'RP-2-322' });
    expect(row().siigoReceiptNumber).toBe('RP-2-322');
    expect(siigo.receipts).toHaveLength(1);
  });

  it.each(['504', 'unhandled', 'documents_service', 'network', 'empty'] as PostMode[])(
    'tras un fallo sin confirmar (%s), insistir no vuelve a enviar',
    async (mode) => {
      siigo.postMode = mode;
      for (let i = 0; i < 6; i++) expect((await sync()).status).toBe('UNCONFIRMED');
      expect(siigo.receiptPosts).toBe(1);
      expect(row().siigoReceiptNumber).toBeNull();
    },
  );

  it('si el recibo aparece más tarde, el siguiente intento lo enlaza', async () => {
    siigo.postMode = '504';
    await sync();
    siigo.add();
    expect(await sync()).toMatchObject({ status: 'LINKED', receiptNumber: 'RP-2-322' });
    expect(siigo.receiptPosts).toBe(1);
  });

  it('pasada la espera y sin recibo en Siigo, permite un nuevo envío', async () => {
    siigo.postMode = 'unhandled';
    await sync();
    siigo.postMode = 'ok';
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);
    expect((await sync()).status).toBe('CREATED');
  });

  it('un rechazo por datos inválidos informa el error y permite corregir y reintentar enseguida', async () => {
    siigo.postMode = 'invalid';
    await expect(sync()).rejects.toThrow('Siigo rechazó el recibo: bad date.');
    siigo.postMode = 'ok';
    expect((await sync()).status).toBe('CREATED');
  });

  it('con recibos repetidos en Siigo no envía ni elige uno por su cuenta', async () => {
    for (let i = 0; i < 5; i++) siigo.add();
    const res = await sync();
    expect(res.status).toBe('EXISTS');
    expect(res.matches?.map((m) => m.number)).toEqual(['RP-2-322', 'RP-2-323', 'RP-2-324', 'RP-2-325', 'RP-2-326']);
    expect(siigo.receiptPosts).toBe(0);
    expect(row().siigoReceiptNumber).toBeNull();
  });

  it('encuentra el recibo aunque esté en otra página', async () => {
    for (let i = 0; i < 120; i++) siigo.add({ supplier: { identification: `9${i}` } });
    siigo.add();
    expect((await sync()).status).toBe('EXISTS');
  });

  it('no confunde recibos de otra cédula, valor, fecha o tipo, ni los enlazados a otra compra', async () => {
    siigo.add({ supplier: { identification: '999' } });
    siigo.add({ payment: { value: 1 } });
    siigo.add({ date: '2026-12-01' });
    siigo.add({ document: { id: 1 } });
    const other = siigo.add();
    rows.push({ ...basePurchase, id: 'p2', siigoReceiptId: other.id, siigoReceiptNumber: other.name });
    expect((await sync()).status).toBe('CREATED');
  });

  it('si no puede leer la lista completa de Siigo, no envía nada', async () => {
    siigo.listFails = true;
    await expect(sync()).rejects.toMatchObject({ status: 503, response: { code: 'SIIGO_UNAVAILABLE' } });
    expect(siigo.receiptPosts).toBe(0);
  });

  it('reconoce un recibo creado a mano con otra fecha cercana y no lo duplica', async () => {
    siigo.add({ date: '2026-12-23' });
    expect((await sync()).status).toBe('EXISTS');
    expect(siigo.receiptPosts).toBe(0);
  });

  it('una falla de autenticación de Siigo nunca responde 401 (sacaría al usuario de la app)', async () => {
    siigo.auth = 'down';
    await expect(sync()).rejects.toMatchObject({ status: 503, response: { code: 'SIIGO_UNAVAILABLE' } });
    siigo.auth = 'rejected';
    await expect(sync()).rejects.toMatchObject({ status: 502 });
  });

  it('los mensajes al usuario no muestran JSON ni códigos técnicos', async () => {
    siigo.postMode = 'documents_service';
    const { message } = await sync();
    expect(message).toContain('Siigo está presentando fallas');
    expect(message).not.toMatch(/[{}[\]]|documents_service|HTTP/);
  });

  it('eliminar en Siigo un recibo hecho a mano permite cargarlo de una vez desde la app', async () => {
    siigo.add();
    expect((await sync()).status).toBe('EXISTS');
    siigo.receipts = [];
    expect((await sync()).status).toBe('CREATED');
  });

  it('rechaza dos envíos simultáneos de la misma compra', async () => {
    const results = await Promise.allSettled([sync(), sync()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(siigo.receiptPosts).toBe(1);
  });

  describe('barequero (tercero)', () => {
    beforeEach(() => (siigo.customers = []));

    it('quita el indicativo 57 del teléfono', async () => {
      row().vendorPhone = '+57 300 123 4567';
      await sync();
      expect(siigo.customerPosts[0].phones[0].number).toBe('3001234567');
    });

    it('avisa con claridad si el teléfono tiene más de 10 dígitos', async () => {
      row().vendorPhone = '3001234567 - 3007654321';
      await expect(sync()).rejects.toThrow('máximo 10');
      expect(siigo.customerPosts).toHaveLength(0);
    });

    it('si Siigo no responde al buscarlo, no intenta crearlo', async () => {
      siigo.customerGet = 'fails';
      await expect(sync()).rejects.toMatchObject({ response: { code: 'SIIGO_UNAVAILABLE' } });
      expect(siigo.customerPosts).toHaveLength(0);
    });

    it('si lo crea con respuesta vacía, lo encuentra y continúa', async () => {
      siigo.customerPost = 'creates-empty';
      expect((await sync()).status).toBe('CREATED');
    });

    it('si no confirma su creación, no envía el recibo', async () => {
      siigo.customerPost = 'empty';
      await expect(sync()).rejects.toMatchObject({ response: { code: 'SIIGO_UNAVAILABLE' } });
      expect(siigo.receiptPosts).toBe(0);
    });
  });

  describe('enlazar y desvincular', () => {
    it('enlaza el recibo elegido entre varios', async () => {
      for (let i = 0; i < 5; i++) siigo.add();
      const { matches } = await service.findPurchaseReceipts('p314', 'comp-1');
      const res = await service.linkPurchaseReceipt('p314', 'comp-1', matches[0].id);
      expect(res.receiptNumber).toBe('RP-2-322');
      expect(row().siigoReceiptNumber).toBe('RP-2-322');
    });

    it('no enlaza un recibo que no coincide', async () => {
      const r = siigo.add({ supplier: { identification: '999' } });
      await expect(service.linkPurchaseReceipt('p314', 'comp-1', r.id)).rejects.toThrow(HttpException);
      expect(row().siigoReceiptNumber).toBeNull();
    });

    it('no desvincula mientras el recibo exista en Siigo', async () => {
      const r = siigo.add();
      Object.assign(row(), { siigoReceiptId: r.id, siigoReceiptNumber: r.name });
      await expect(service.unlinkPurchaseReceipt('p314', 'comp-1')).rejects.toThrow('todavía existe');
      expect(row().siigoReceiptNumber).toBe('RP-2-322');
    });

    it('no desvincula si no puede consultar Siigo', async () => {
      Object.assign(row(), { siigoReceiptId: 'x', siigoReceiptNumber: 'RP-2-327' });
      siigo.listFails = true;
      await expect(service.unlinkPurchaseReceipt('p314', 'comp-1')).rejects.toThrow(HttpException);
      expect(row().siigoReceiptNumber).toBe('RP-2-327');
    });

    it('desvincula si se eliminó, aunque Siigo ya haya reutilizado el número, y solo toca el enlace', async () => {
      Object.assign(row(), { siigoReceiptId: 'eliminado', siigoReceiptNumber: 'RP-2-322' });
      siigo.add({ supplier: { identification: '999' } }); // otro recibo que tomó el RP-2-322
      await service.unlinkPurchaseReceipt('p314', 'comp-1');
      expect(row()).toEqual(basePurchase);
      expect((await sync()).receiptNumber).toBe('RP-2-323');
    });

    it('no toca compras de otra empresa', async () => {
      await expect(service.findPurchaseReceipts('p314', 'otra')).rejects.toThrow('no existe');
      await expect(service.unlinkPurchaseReceipt('p314', 'otra')).rejects.toThrow('no existe');
    });

    it('solo se permite en Modo Soporte', async () => {
      const c = new SiigoController(service);
      const admin = { role: 'ADMIN' };
      await expect(c.findPurchaseReceipts('comp-1', admin, 'p314')).rejects.toThrow(ForbiddenException);
      await expect(c.linkPurchaseReceipt('comp-1', admin, 'p314', { receiptId: 'x' })).rejects.toThrow(ForbiddenException);
      await expect(c.unlinkPurchaseReceipt('comp-1', admin, 'p314')).rejects.toThrow(ForbiddenException);
      await expect(c.setReceiptNumber('comp-1', admin, 'p314', { receiptNumber: 'RP-2-322' })).rejects.toThrow(ForbiddenException);
    });
  });

  describe('número escrito a mano', () => {
    const set = (n: string, confirm?: boolean) => service.setReceiptNumber('p314', 'comp-1', n, confirm);

    it('entre los repetidos, guarda el que se firmó', async () => {
      for (let i = 0; i < 5; i++) siigo.add();
      expect(await set(' rp-2-324 ')).toMatchObject({ success: true, receiptNumber: 'RP-2-324' });
      expect(row()).toMatchObject({ siigoReceiptNumber: 'RP-2-324', siigoReceiptId: siigo.receipts[2].id });
    });

    it('rechaza un número inexistente, de otra cédula o de otra compra, aunque se confirme', async () => {
      siigo.add({ supplier: { identification: '999' } });
      const used = siigo.add();
      rows.push({ ...basePurchase, id: 'p2', consecutive: '320', siigoReceiptNumber: used.name });
      await expect(set('RP-2-999', true)).rejects.toThrow('no existe');
      await expect(set('RP-2-322', true)).rejects.toThrow('otra cédula');
      await expect(set('RP-2-323', true)).rejects.toThrow('compra 320');
      expect(row().siigoReceiptNumber).toBeNull();
    });

    it('pide confirmar si el valor o la fecha no coinciden', async () => {
      siigo.add({ payment: { value: 29000000 }, date: '2026-12-01' });
      const res = await set('RP-2-322');
      expect(res.status).toBe('NEEDS_CONFIRMATION');
      expect(res.message).toMatch(/valor[^]*fecha/);
      expect(row().siigoReceiptNumber).toBeNull();
      expect((await set('RP-2-322', true)).success).toBe(true);
    });

    it('con Siigo caído permite guardarlo solo si se confirma', async () => {
      siigo.listFails = true;
      expect((await set('RP-2-324')).status).toBe('NEEDS_CONFIRMATION');
      expect(row().siigoReceiptNumber).toBeNull();
      expect((await set('RP-2-324', true)).success).toBe(true);
      expect(row()).toMatchObject({ siigoReceiptNumber: 'RP-2-324', siigoReceiptId: null });
      expect((await sync()).status).toBe('ALREADY_LINKED');
    });

    it('corrige un número mal enlazado, con confirmación', async () => {
      siigo.add();
      siigo.add();
      await set('RP-2-322');
      expect((await set('RP-2-323')).message).toContain('reemplazará el RP-2-322');
      await set('RP-2-323', true);
      expect(row().siigoReceiptNumber).toBe('RP-2-323');
      expect(siigo.receiptPosts).toBe(0);
    });
  });

  it('nunca edita ni borra en Siigo', async () => {
    siigo.postMode = 'creates-then-504';
    await sync();
    siigo.receipts = [];
    await service.unlinkPurchaseReceipt('p314', 'comp-1');
    expect(siigo.otherWrites).toEqual([]);
  });
});
