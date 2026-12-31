import { Global, Module } from '@nestjs/common';
import { AccessService } from './access.service';
import { HierarchyService } from './hierarchy.service';

/** Global so JwtAuthGuard (used by controllers in every module) can load access profiles. */
@Global()
@Module({
  providers: [AccessService, HierarchyService],
  exports: [AccessService, HierarchyService],
})
export class AccessModule {}
