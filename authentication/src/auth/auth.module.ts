import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { UsersModule } from '../users/users.module';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { RolesGuard } from './guards/roles.guard';
import { UnitsGuard } from './guards/units.guard';
import { SessoesRevogadasController } from './sessoes-revogadas.controller';
import { SessoesRevogadasService } from './sessoes-revogadas.service';

@Module({
  imports: [
    ConfigModule, // garante acesso ao .env
    UsersModule,
    PrismaModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: configService.get<string>('JWT_EXPIRATION_TIME'),
        },
      }),
    }),
  ],
  providers: [
    AuthService,
    JwtStrategy,
    RolesGuard,
    UnitsGuard,
    SessoesRevogadasService,
  ],
  controllers: [AuthController, SessoesRevogadasController],
  exports: [
    AuthService,
    JwtStrategy,
    PassportModule,
    JwtModule,
    RolesGuard,
    UnitsGuard,
  ],
})
export class AuthModule {}
