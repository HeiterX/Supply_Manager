import 'dotenv/config';

import { createHmac, randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { AUTH_COOKIE_NAME } from '../src/auth/auth.constants.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

describe('CORE-03 session security', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const ids: string[] = [];
  const password = 'Synthetic-C0re-03-password';
  const suffix = randomUUID().slice(0, 8);
  const admin = 's58admin_' + suffix;
  const employee = 's58user_' + suffix;
  const replacement = 's58replacement_' + suffix;
  let employeeId: string;

  const http = () => request(app.getHttpServer());
  const login = (username: string, value = password) =>
    http().post('/api/v1/auth/login').send({ username, password: value });

  async function session(username: string) {
    const response = await login(username).expect(200);
    const header: unknown = response.headers['set-cookie'];
    if (!Array.isArray(header) || typeof header[0] !== 'string') throw new Error('Missing cookie');
    const cookie = header[0].split(';', 1)[0];
    const csrf = await http().get('/api/v1/auth/csrf').set('Cookie', cookie).expect(200);
    return { cookie, csrf: csrf.body.csrfToken as string };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);

    for (const username of [admin, employee, replacement]) {
      const result = await http().post('/api/v1/auth/register')
        .send({ username, password: username === replacement ? password + '-new' : password, fullName: 'Synthetic CORE-03 Verify' })
        .expect(201);
      const id = result.body.user.id as string;
      ids.push(id);
      await prisma.user.update({
        where: { id }, data: { status: 'ACTIVE', role: username === admin ? 'ADMIN' : 'EMPLOYEE' },
      });
      if (username === employee) employeeId = id;
    }
  });

  afterAll(async () => {
    if (prisma && ids.length) {
      await prisma.securityAuditEvent.deleteMany({ where: { targetUserId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
    await app?.close();
  });

  it('uses the same wrong-credential response and enforces a finite normalized login window', async () => {
    const wrong = await login(admin, 'Wrong-test-password').expect(401);
    const absent = await login('s58absent_' + suffix).expect(401);
    expect(absent.body).toEqual(wrong.body);

    for (let i = 1; i < 10; i++) {
      await login(i % 2 ? admin.toUpperCase() : ' ' + admin + ' ', 'Wrong-test-password').expect(401);
    }
    const limited = await login(admin).expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
    const key = (scope: string[]) => createHmac('sha256', process.env.JWT_SECRET ?? '')
      .update(JSON.stringify(['core03-login', ...scope]))
      .digest('hex');
    const keys = [key(['pair', '127.0.0.1', admin]), key(['pair', '::1', admin])];
    expect((await prisma.authLoginWindow.updateMany({
      where: { key: { in: keys } }, data: { expiresAt: new Date(0) },
    })).count).toBe(1);
    await login(admin).expect(200);
  });

  it('requires CSRF for active logout and revokes just the current session', async () => {
    const first = await session(employee);
    const second = await session(employee);
    expect(first.cookie).not.toEqual(second.cookie);
    await http().post('/api/v1/auth/logout').set('Cookie', first.cookie).expect(403);
    await http().get('/api/v1/auth/me').set('Cookie', first.cookie).expect(200);
    await http().post('/api/v1/auth/logout').set('Cookie', first.cookie)
      .set('X-CSRF-Token', first.csrf).expect(204);
    await http().get('/api/v1/auth/me').set('Cookie', first.cookie).expect(401);
    await http().get('/api/v1/auth/me').set('Cookie', second.cookie).expect(200);
    await http().post('/api/v1/auth/logout').set('Cookie', first.cookie).expect(204);
  });

  it('keeps old sessions revoked after an audited admin block and unblock', async () => {
    const manager = await session(admin);
    const existing = await session(employee);
    const path = '/api/v1/admin/users/' + employeeId;
    await http().patch(path + '/unblock').set('Cookie', existing.cookie)
      .set('X-CSRF-Token', existing.csrf).expect(403);
    await http().patch(path + '/block').set('Cookie', manager.cookie)
      .set('X-CSRF-Token', manager.csrf).expect(200);
    await http().get('/api/v1/auth/me').set('Cookie', existing.cookie).expect(401);
    await http().patch(path + '/unblock').set('Cookie', manager.cookie).expect(403);
    await http().patch(path + '/unblock').set('Cookie', manager.cookie)
      .set('X-CSRF-Token', manager.csrf).expect(200);
    await http().get('/api/v1/auth/me').set('Cookie', existing.cookie).expect(401);
    expect(await prisma.securityAuditEvent.count({
      where: { targetUserId: employeeId, action: 'USER_UNBLOCKED' },
    })).toBe(1);
    await login(employee).expect(200);
  });

  it('invalidates every session when the stored password changes', async () => {
    const first = await session(employee);
    const second = await session(employee);
    const { passwordHash } = await prisma.user.findUniqueOrThrow({
      where: { username: replacement }, select: { passwordHash: true },
    });
    await prisma.user.update({ where: { id: employeeId }, data: { passwordHash } });
    for (const { cookie } of [first, second]) {
      await http().get('/api/v1/auth/me').set('Cookie', cookie).expect(401);
    }
    await login(employee).expect(401);
    await login(employee, password + '-new').expect(200);
  });

  it('rejects expired JWTs even when their server session still exists', async () => {
    const response = await login(replacement, password + '-new').expect(200);
    const header: unknown = response.headers['set-cookie'];
    if (!Array.isArray(header) || typeof header[0] !== 'string') throw new Error('Missing cookie');
    const claims = app.get(JwtService).decode<{ sub: string; sid: string }>(
      header[0].split(';', 1)[0].slice(AUTH_COOKIE_NAME.length + 1),
    );
    expect(await prisma.authSession.count({ where: { id: claims.sid } })).toBe(1);
    const expired = app.get(JwtService).sign({ sub: claims.sub, sid: claims.sid }, { expiresIn: -1 });
    await http().get('/api/v1/auth/me').set('Cookie', AUTH_COOKIE_NAME + '=' + expired).expect(401);
  });
});
