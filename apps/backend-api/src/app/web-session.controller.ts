import { Body, Controller, HttpCode, Post, Req, UsePipes } from '@nestjs/common';
import { WebSessionService } from '../auth/web-session.service';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import {
  RefreshWebSessionDto,
  RefreshWebSessionSchema,
  WebSessionDto,
  WebSessionSchema,
} from './dto/web-session.schemas';

interface ClientRequest {
  ip?: string;
  connection?: { remoteAddress?: string };
}

@Controller('web')
export class WebSessionController {
  constructor(private readonly webSessions: WebSessionService) {}

  @Post('session')
  @HttpCode(200)
  @UsePipes(new ZodValidationPipe(WebSessionSchema))
  async createSession(
    @Body() body: WebSessionDto,
    @Req() req: ClientRequest,
  ) {
    return this.webSessions.createSession(
      body.turnstileToken,
      req.ip ?? req.connection?.remoteAddress,
    );
  }

  @Post('session/refresh')
  @HttpCode(200)
  @UsePipes(new ZodValidationPipe(RefreshWebSessionSchema))
  async refresh(@Body() body: RefreshWebSessionDto) {
    return this.webSessions.refreshSession(body.token);
  }
}
