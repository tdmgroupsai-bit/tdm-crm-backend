import { IsUUID, ValidateIf } from 'class-validator';

export class MapAdSourceDto {
  // The project the ad advertises; null clears the mapping.
  @ValidateIf((o: MapAdSourceDto) => o.projectId !== null)
  @IsUUID()
  projectId!: string | null;
}
