import { IsBoolean, IsOptional, Matches } from 'class-validator';

export class SetSiigoReceiptNumberDto {
  /** Número tal como aparece en Siigo, p. ej. RP-2-322. */
  @Matches(/^\s*RP-\d+-\d+\s*$/i, { message: 'Escribe el número como aparece en Siigo, por ejemplo RP-2-322.' })
  receiptNumber: string;

  /** Confirma guardar aunque no se pueda verificar, haya diferencias o se reemplace otro número. */
  @IsOptional()
  @IsBoolean({ message: 'La confirmación no es válida.' })
  confirm?: boolean;
}
