import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class SendWhatsAppMessageDto {
  @IsNotEmpty({ message: 'text is required' })
  @IsString()
  @MaxLength(4096)
  text!: string;
}
