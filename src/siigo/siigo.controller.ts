import { Body, Controller, ForbiddenException, Get, Post, Param, UseGuards } from '@nestjs/common';
import {
  SiigoService,
  SiigoTestResult,
  SiigoSyncReceiptResult,
  SiigoImportCustomersResult,
  SiigoImportPurchasesResult,
  SiigoPurchaseReceiptsResult,
} from './siigo.service';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { Role } from '@prisma/client';
import { CurrentCompanyId, CurrentUser } from '../auth/current-user.decorator';
import { LinkSiigoReceiptDto } from './dto/link-siigo-receipt.dto';
import { SetSiigoReceiptNumberDto } from './dto/set-siigo-receipt-number.dto';

@Controller('siigo')
@UseGuards(AuthGuard, RolesGuard)
export class SiigoController {
  constructor(private readonly siigoService: SiigoService) {}

  @Get('test-connection')
  @Roles(Role.ADMIN)
  async testConnection(@CurrentCompanyId() companyId: string): Promise<SiigoTestResult> {
    return this.siigoService.testConnection(companyId);
  }

  @Post('purchases/:id/sync')
  @Roles(Role.ADMIN, Role.BAREQUERO_OPERATOR)
  async syncPurchaseReceipt(
    @CurrentCompanyId() companyId: string,
    @Param('id') purchaseId: string,
  ): Promise<SiigoSyncReceiptResult> {
    return this.siigoService.syncPurchaseReceipt(purchaseId, companyId);
  }

  /** Busca en Siigo (solo lectura) los recibos que coinciden con la compra. */
  @Get('purchases/:id/receipts')
  @Roles(Role.ADMIN)
  async findPurchaseReceipts(
    @CurrentCompanyId() companyId: string,
    @CurrentUser() user: any,
    @Param('id') purchaseId: string,
  ): Promise<SiigoPurchaseReceiptsResult> {
    this.assertSupportMode(user);
    return this.siigoService.findPurchaseReceipts(purchaseId, companyId);
  }

  /** Enlaza la compra con un recibo que ya existe en Siigo. No modifica nada en Siigo. */
  @Post('purchases/:id/link')
  @Roles(Role.ADMIN)
  async linkPurchaseReceipt(
    @CurrentCompanyId() companyId: string,
    @CurrentUser() user: any,
    @Param('id') purchaseId: string,
    @Body() dto: LinkSiigoReceiptDto,
  ): Promise<SiigoSyncReceiptResult> {
    this.assertSupportMode(user);
    return this.siigoService.linkPurchaseReceipt(
      purchaseId,
      companyId,
      dto.receiptId,
      user.originalSuperAdminId,
    );
  }

  /** Último recurso: guarda el número de RP escrito a mano. No modifica nada en Siigo. */
  @Post('purchases/:id/receipt-number')
  @Roles(Role.ADMIN)
  async setReceiptNumber(
    @CurrentCompanyId() companyId: string,
    @CurrentUser() user: any,
    @Param('id') purchaseId: string,
    @Body() dto: SetSiigoReceiptNumberDto,
  ): Promise<SiigoSyncReceiptResult> {
    this.assertSupportMode(user);
    return this.siigoService.setReceiptNumber(
      purchaseId,
      companyId,
      dto.receiptNumber,
      dto.confirm,
      user.originalSuperAdminId,
    );
  }

  /** Quita el RP de la compra, solo si ese recibo ya no existe en Siigo. No modifica nada en Siigo. */
  @Post('purchases/:id/unlink')
  @Roles(Role.ADMIN)
  async unlinkPurchaseReceipt(
    @CurrentCompanyId() companyId: string,
    @CurrentUser() user: any,
    @Param('id') purchaseId: string,
  ): Promise<SiigoSyncReceiptResult> {
    this.assertSupportMode(user);
    return this.siigoService.unlinkPurchaseReceipt(purchaseId, companyId, user.originalSuperAdminId);
  }

  private assertSupportMode(user: any): void {
    if (user?.isImpersonating !== true) {
      throw new ForbiddenException(
        'Solo el Super Administrador, en Modo Soporte, puede enlazar o desvincular recibos de Siigo.',
      );
    }
  }

  @Post('import-barequeros')
  @Roles(Role.ADMIN)
  async importBarequeros(@CurrentCompanyId() companyId: string): Promise<SiigoImportCustomersResult> {
    return this.siigoService.importBarequerosFromSiigo(companyId);
  }

  @Post('import-purchases')
  @Roles(Role.ADMIN)
  async importPurchases(@CurrentCompanyId() companyId: string): Promise<SiigoImportPurchasesResult> {
    return this.siigoService.importPurchasesFromSiigo(companyId);
  }
}
