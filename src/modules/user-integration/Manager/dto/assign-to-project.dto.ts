import { IsUUID } from 'class-validator';

export class AssignToProjectDto {
  @IsUUID()
  projectId!: string;
}
