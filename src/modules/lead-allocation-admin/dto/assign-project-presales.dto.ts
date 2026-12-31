import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AssignProjectPresalesDto {
  @ApiProperty({ description: 'User ID of the person to add to this project’s team — anyone who receives leads' })
  @IsUUID()
  presalesId!: string;
}