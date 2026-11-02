import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { SessionOnly } from '../../../../common/auth/session-only.decorator';
import { PersonalAccessTokenService } from '../../../../common/auth/personal-access-token.service';
import { AuthenticatedUser, CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { CreatePersonalAccessTokenDto } from '../dto/create-personal-access-token.dto';

// Every org role may hold tokens for itself; the service refuses Super Admins.
@ApiTags('auth')
@UseGuards(JwtAuthGuard)
@Controller('auth/personal-access-tokens')
export class PersonalAccessTokensController {
  constructor(private readonly tokens: PersonalAccessTokenService) {}

  @Post()
  @SessionOnly()
  @ApiOperation({ summary: 'Create a personal access token for an app acting for you (e.g. the AI connector). The token is returned once.' })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreatePersonalAccessTokenDto) {
    return this.tokens.create(actor, dto.name, dto.expiresInDays);
  }

  @Get()
  @ApiOperation({ summary: 'Your working personal access tokens (connected apps)' })
  list(@CurrentUser() actor: AuthenticatedUser) {
    return this.tokens.list(actor);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke one of your tokens; "current" revokes the token this request is made with' })
  revoke(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.tokens.revoke(actor, id);
  }
}
