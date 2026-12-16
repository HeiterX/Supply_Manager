import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

import { PrismaService } from '../prisma/prisma.service.js';
import { AUTH_TOKEN_TTL_SECONDS } from './auth.constants.js';
import type { AuthUser, JwtPayload } from './auth.types.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';

const scrypt = promisify(scryptCallback);
const PASSWORD_KEY_LENGTH = 64;
const DUMMY_PASSWORD_HASH = 'scrypt$core03-placeholder$' + '0'.repeat(PASSWORD_KEY_LENGTH * 2);

const safeUserSelect = {
  id: true,
  fullName: true,
  username: true,
  email: true,
  phone: true,
  department: true,
  position: true,
  role: true,
  status: true,
  telegramChatId: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const username = dto.username.trim().toLowerCase();
    const email = this.optionalLowercase(dto.email);

    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [
          { username },
          ...(email ? [{ email }] : []),
        ],
      },
      select: {
        username: true,
        email: true,
      },
    });

    if (existingUser) {
      if (existingUser.username === username) {
        throw new ConflictException('Пользователь с таким логином уже существует');
      }

      throw new ConflictException('Пользователь с такой электронной почтой уже существует');
    }

    const passwordHash = await this.hashPassword(dto.password);

    const user = await this.prisma.user.create({
      data: {
        fullName: dto.fullName.trim(),
        username,
        email,
        phone: this.optionalTrim(dto.phone),
        department: this.optionalTrim(dto.department),
        position: this.optionalTrim(dto.position),
        passwordHash,
        role: 'EMPLOYEE',
        status: 'PENDING',
      },
      select: safeUserSelect,
    });

    return {
      message: 'Регистрация завершена. Учётная запись ожидает подтверждения.',
      user,
    };
  }

  async login(dto: LoginDto) {
    const username = dto.username.trim().toLowerCase();

    const user = await this.prisma.user.findUnique({
      where: { username },
    });

    const valid = await this.verifyPassword(dto.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !valid) {
      throw new UnauthorizedException('Неверный логин или пароль');
    }

    if (user.status === 'PENDING') {
      throw new ForbiddenException(
        'Учётная запись ожидает подтверждения администратором',
      );
    }

    if (user.status === 'BLOCKED') {
      throw new ForbiddenException('Учётная запись заблокирована');
    }

    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_SECONDS * 1000);
    const activeUser = await this.prisma.$transaction(async (tx) => {
      // Serialize issuance with password/status changes and their revocation trigger.
      const [current] = await tx.$queryRaw<Array<{ status: string; passwordHash: string }>>`
        SELECT "status", "passwordHash" FROM ${this.prisma.authTable('User')} WHERE "id" = ${user.id} FOR SHARE`;
      if (current?.status !== 'ACTIVE' || current.passwordHash !== user.passwordHash) {
        throw new UnauthorizedException('Повторите вход');
      }
      await tx.authSession.create({ data: { id: sessionId, userId: user.id, expiresAt } });
      return tx.user.findUniqueOrThrow({ where: { id: user.id }, select: safeUserSelect });
    });

    const payload: JwtPayload = { sub: activeUser.id, sid: sessionId };
    const accessToken = await this.jwtService.signAsync(payload, {
      expiresIn: AUTH_TOKEN_TTL_SECONDS,
    });

    return { accessToken, user: activeUser };
  }

  private async verifySessionToken(token: string): Promise<JwtPayload> {
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
        throw new Error('Unsupported session');
      }
      return payload;
    } catch {
      throw new UnauthorizedException('Сессия недействительна или истекла');
    }
  }

  async getUserFromToken(token: string): Promise<AuthUser> {
    const { sub, sid } = await this.verifySessionToken(token);
    const user = await this.prisma.user.findFirst({
      where: {
        id: sub,
        status: 'ACTIVE',
        authSessions: { some: { id: sid, expiresAt: { gt: new Date() } } },
      },
      select: safeUserSelect,
    });
    if (!user) {
      throw new UnauthorizedException('Сессия недействительна или истекла');
    }
    return user;
  }

  async logout(token: string): Promise<void> {
    const payload = await this.verifySessionToken(token).catch(() => null);
    if (!payload) return;
    await this.prisma.authSession.deleteMany({ where: { id: payload.sid, userId: payload.sub } });
  }

  private async hashPassword(password: string) {
    const salt = randomBytes(16).toString('hex');
    const derivedKey = (await scrypt(
      password,
      salt,
      PASSWORD_KEY_LENGTH,
    )) as Buffer;

    return `scrypt$${salt}$${derivedKey.toString('hex')}`;
  }

  private async verifyPassword(password: string, storedHash: string) {
    const [algorithm, salt, hashHex] = storedHash.split('$');

    if (algorithm !== 'scrypt' || !salt || !hashHex) {
      return false;
    }

    const storedKey = Buffer.from(hashHex, 'hex');

    if (storedKey.length !== PASSWORD_KEY_LENGTH) {
      return false;
    }

    const derivedKey = (await scrypt(
      password,
      salt,
      storedKey.length,
    )) as Buffer;

    return timingSafeEqual(storedKey, derivedKey);
  }

  private optionalTrim(value?: string) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }

  private optionalLowercase(value?: string) {
    const trimmed = value?.trim().toLowerCase();
    return trimmed ? trimmed : null;
  }
}
