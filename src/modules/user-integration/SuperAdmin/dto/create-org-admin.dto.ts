import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsOptional, IsString, MinLength } from 'class-validator';

export class CreateOrgAdminDto {
  // Lower-cased on the way in: login looks the account up by
  // email.toLowerCase(), so an address stored with any capitals could never
  // be signed into.
  @ApiProperty({ example: 'admin@clientcompany.com' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail()
  adminEmail!: string;

  @ApiProperty({
    required: false,
    example: 'StrongPass@123',
    description:
      'Optional. Leave it out and a strong temporary password is generated and emailed to the admin with their verification link (the AI connector never sets or sees it).',
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  adminPassword?: string;

  @ApiProperty({ example: 'Jane' })
  @IsNotEmpty()
  @IsString()
  adminFirstName!: string;

  @ApiProperty({ example: 'Doe' })
  @IsNotEmpty()
  @IsString()
  adminLastName!: string;
}
