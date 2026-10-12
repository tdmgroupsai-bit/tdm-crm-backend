import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { contentDisposition } from '../../../common/utils/upload.util';
import { SyncCallsDto } from '../dto/sync-calls.dto';
import { CallsService } from '../services/calls.service';
import { MAX_RECORDING_BYTES } from '../services/call-recording-storage.service';

// What the mobile app talks to: which numbers are leads, the calls made with
// them, and each call's recording.
@ApiTags('calls')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('calls')
export class CallsController {
  constructor(private readonly callsService: CallsService) {}

  @Get('lead-numbers')
  @ApiOperation({ summary: "Normalized phone numbers of every lead the caller can see — the app's on-device filter" })
  leadNumbers(@CurrentUser() user: AuthenticatedUser) {
    return this.callsService.leadNumbers(user);
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Store calls from the phone's call log; calls with non-lead numbers are dropped, repeats ignored" })
  sync(@CurrentUser() user: AuthenticatedUser, @Body() dto: SyncCallsDto) {
    return this.callsService.sync(user, dto);
  }

  @Post(':id/recording')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_RECORDING_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiOperation({ summary: "Upload a call's recording (audio, up to 50 MB) — by the user who made the call, once" })
  uploadRecording(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.callsService.uploadRecording(user, id, file);
  }

  @Get(':id/recording')
  @ApiOperation({ summary: "Stream a call's recording; honours Range requests so players can seek" })
  async recording(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.callsService.openRecording(user, id, range);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600', 'Accept-Ranges': 'bytes' });
    if (file.range) {
      res.status(HttpStatus.PARTIAL_CONTENT);
      res.set('Content-Range', `bytes ${file.range.start}-${file.range.end}/${file.size}`);
    }
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      length: file.range ? file.range.end - file.range.start + 1 : file.size,
      disposition: contentDisposition('inline', file.fileName),
    });
  }
}

// Lead-scoped call history — lives here rather than on LeadsController so
// everything about calls stays in this module.
@ApiTags('calls')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('leads/:leadId/calls')
export class LeadCallsController {
  constructor(private readonly callsService: CallsService) {}

  @Get()
  @ApiOperation({ summary: "A lead's calls, newest first, for anyone who can see the lead" })
  list(@CurrentUser() user: AuthenticatedUser, @Param('leadId', new ParseUUIDPipe()) leadId: string) {
    return this.callsService.listForLead(user, leadId);
  }
}
