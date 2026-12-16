import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';

import { PrismaService } from '../prisma/prisma.service.js';

const WINDOW_SECONDS = 60;
const SOURCE_LIMIT = 180;
const USER_SOURCE_LIMIT = 10;
const USER_LIMIT = 30;

export class LoginThrottledException extends HttpException {
  constructor(readonly retryAfter: number) {
    super('Слишком много попыток входа. Попробуйте позже.', HttpStatus.TOO_MANY_REQUESTS);
  }
}

@Injectable()
export class LoginThrottleService {
  private nextCleanup = 0;

  constructor(private readonly prisma: PrismaService) {}

  async reserve(username: string, source: string): Promise<void> {
    const now = Date.now();
    const windows = this.prisma.authTable('AuthLoginWindow');
    const sessions = this.prisma.authTable('AuthSession');
    if (now >= this.nextCleanup) {
      this.nextCleanup = now + WINDOW_SECONDS * 1000;
      // Indexed, bounded cleanup; no background worker or raw usernames/IPs.
      await this.prisma.$executeRaw`
DELETE FROM ${windows} WHERE "expiresAt" <= statement_timestamp() AND "key" IN (
  SELECT "key" FROM ${windows} WHERE "expiresAt" <= statement_timestamp()
  ORDER BY "expiresAt" LIMIT 10000
)`;
      await this.prisma.$executeRaw`
DELETE FROM ${sessions} WHERE "expiresAt" <= statement_timestamp() AND "id" IN (
  SELECT "id" FROM ${sessions} WHERE "expiresAt" <= statement_timestamp()
  ORDER BY "expiresAt" LIMIT 10000
)`;
    }

    // Source first: a single busy client cannot create unbounded login buckets.
    await this.consume(['source', source], SOURCE_LIMIT);
    await this.consume(['pair', source, username], USER_SOURCE_LIMIT);
    await this.consume(['user', username], USER_LIMIT);
  }

  private async consume(scope: string[], limit: number): Promise<void> {
    // AuthModule already requires a strong secret at startup.
    const key = createHmac('sha256', process.env.JWT_SECRET ?? '')
      .update(JSON.stringify(['core03-login', ...scope]))
      .digest('hex');
    const windows = this.prisma.authTable('AuthLoginWindow');
    const [row] = await this.prisma.$queryRaw<Array<{ attempts: number; retryAfter: number }>>`
INSERT INTO ${windows} AS bucket ("key", "attempts", "expiresAt")
VALUES (${key}, 1, statement_timestamp() + ${WINDOW_SECONDS} * interval '1 second')
ON CONFLICT ("key") DO UPDATE SET
  "attempts" = CASE WHEN bucket."expiresAt" <= statement_timestamp() THEN 1
    ELSE LEAST(bucket."attempts" + 1, ${limit} + 1) END,
  "expiresAt" = CASE WHEN bucket."expiresAt" <= statement_timestamp()
    THEN EXCLUDED."expiresAt" ELSE bucket."expiresAt" END
RETURNING "attempts", GREATEST(1, CEIL(EXTRACT(EPOCH FROM
  ("expiresAt" - statement_timestamp()))))::integer AS "retryAfter"`;
    if (row.attempts > limit) {
      throw new LoginThrottledException(row.retryAfter);
    }
  }
}
