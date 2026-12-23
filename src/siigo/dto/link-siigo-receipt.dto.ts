import { IsNotEmpty, IsString } from 'class-validator';

export class LinkSiigoReceiptDto {
  /** Identificador interno (UUID) del recibo en Siigo, tal como lo devuelve la búsqueda. */
  @IsString({ message: 'El recibo de Siigo es obligatorio.' })
  @IsNotEmpty({ message: 'El recibo de Siigo es obligatorio.' })
  receiptId: string;
}
