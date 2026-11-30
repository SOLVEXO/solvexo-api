import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, IsNotEmpty, IsOptional, IsIn, ValidateIf } from 'class-validator';

export class LoginDto {
  // G6.7: owner re-authentication with Google/Apple has no password (and identifies the owner by the provider's `sub`, never by e-mail).
  @ValidateIf((o) => !o.authProvider)
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ValidateIf((o) => !o.authProvider)
  @IsString()
  @IsNotEmpty()
  password: string;

  @IsString()
  @IsNotEmpty()
  role: string;

  // Same store-scoping as RegisterDto.storeId — must match the storeId the
  // account was actually registered under, or the lookup won't find it.
  @IsOptional()
  @IsString()
  storeId?: string;

  // G6.7 — owner unlock on a POS till with a FRESH Google/Apple ID token instead of the password (role must be 'seller').
  @IsOptional()
  @IsIn(['google', 'apple'])
  authProvider?: 'google' | 'apple';

  @ValidateIf((o) => !!o.authProvider)
  @IsString()
  @IsNotEmpty()
  token?: string;

  /** The till's store: the account must own it. Required with `authProvider`. */
  @ValidateIf((o) => !!o.authProvider)
  @IsString()
  @IsNotEmpty()
  ownerStoreId?: string;

  /** The till's device id, recorded in the audit row as a hint (the request carries no device token). */
  @IsOptional()
  @IsString()
  deviceId?: string;
}
