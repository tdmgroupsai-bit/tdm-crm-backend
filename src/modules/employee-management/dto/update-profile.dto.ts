import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

export class UpdateProfileDto {
  @ApiProperty({ required: false, example: '+919876543210' })
  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone?: string;

  @ApiProperty({ required: false, example: 'https://cdn.example.com/avatars/u123.jpg' })
  @IsOptional()
  @IsString()
  photoUrl?: string;
}

export class UpdateEmployeeCodeDto {
  @ApiProperty({ example: 'EMP-0042' })
  @IsString()
  employeeCode!: string;
}
