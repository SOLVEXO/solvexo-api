/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { SEO_INTEGRATION_PROVIDERS } from '../schemas/seo-integration.schema';

export class ConnectIntegrationDto {
  @ApiProperty({ description: 'OAuth authorization code (or, for Bing, the pasted API key). Not needed when a "handle" from /options is sent.', required: false })
  @IsOptional() @IsString()
  code?: string;

  @ApiProperty({ description: 'Handle returned by /options: the Google sign-in was already exchanged, so the code is not sent again', required: false })
  @IsOptional() @IsString()
  handle?: string;

  @ApiProperty({ example: 'https://solvexo.store/seo/integrations/callback' })
  @IsString() @IsNotEmpty()
  redirectUri: string;

  @ApiProperty({ description: 'Site URL, GA4 property id, or Merchant Center account id, depending on provider' })
  @IsString() @IsNotEmpty()
  siteIdentifier: string;
}

export class PrepareIntegrationDto {
  @ApiProperty({ description: 'OAuth authorization code from Google' })
  @IsString() @IsNotEmpty()
  code: string;

  @ApiProperty({ example: 'https://solvexo.store/seo/integrations/callback' })
  @IsString() @IsNotEmpty()
  redirectUri: string;
}

export class GetAuthUrlDto {
  @ApiProperty({ example: 'https://solvexo.store/seo/integrations/callback' })
  @IsString() @IsNotEmpty()
  redirectUri: string;
}

export { SEO_INTEGRATION_PROVIDERS };

export function assertValidProvider(provider: string): asserts provider is (typeof SEO_INTEGRATION_PROVIDERS)[number] {
  if (!SEO_INTEGRATION_PROVIDERS.includes(provider as any)) {
    throw new BadRequestException(`provider must be one of: ${SEO_INTEGRATION_PROVIDERS.join(', ')}`);
  }
}
