import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, MinLength } from 'class-validator';

export class CreateOrgAdminDto {
  @ApiProperty({ example: 'admin@clientcompany.com' })
  @IsEmail()
  adminEmail!: string;

  @ApiProperty({ example: 'StrongPass@123' })
  @MinLength(8)
  adminPassword!: string;

  @ApiProperty({ example: 'Jane' })
  @IsNotEmpty()
  @IsString()
  adminFirstName!: string;

  @ApiProperty({ example: 'Doe' })
  @IsNotEmpty()
  @IsString()
  adminLastName!: string;
}
