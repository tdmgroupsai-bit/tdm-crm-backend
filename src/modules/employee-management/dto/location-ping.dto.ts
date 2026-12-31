import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, IsOptional, Max, Min } from 'class-validator';

/**
 * A single location point the browser reports while the employee is checked
 * in — sent at check-in and then roughly every 20 minutes while the CRM stays
 * open. Rejected unless there is an open attendance for today.
 */
export class LocationPingDto {
  @ApiProperty({ example: 19.076, description: 'Latitude' })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ example: 72.8777, description: 'Longitude' })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @ApiProperty({ required: false, example: 24.5, description: 'GPS accuracy radius in metres' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  accuracy?: number;
}
