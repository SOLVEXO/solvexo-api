/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { BlockInputDto } from '../../common/dto/block-input.dto';
import { SectionInputDto } from '../../store-pages/dto/section-input.dto';

export class UpdateFooterDto {
  @ApiProperty({ type: [BlockInputDto], description: 'footer_column / social_link / copyright_text blocks' })
  @IsArray() @ValidateNested({ each: true }) @Type(() => BlockInputDto)
  blocks: BlockInputDto[];

  @ApiProperty({ required: false, enum: ['columns', 'minimal'] })
  @IsOptional() @IsIn(['columns', 'minimal'])
  footerStyle?: string;

  @ApiProperty({ required: false, nullable: true, description: "A Menu id whose items become one synthetic footer_column block (heading = the menu's name) alongside the footer's own social_link/copyright_text blocks — pass null to detach." })
  @IsOptional() @IsString()
  menuId?: string | null;

  @ApiProperty({ required: false, enum: ['none', 'store', 'custom'] })
  @IsOptional() @IsIn(['none', 'store', 'custom'])
  logoSource?: 'none' | 'store' | 'custom';

  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(2048) logoUrl?: string | null;

  @ApiProperty({ required: false, nullable: true, description: 'Where the footer logo links to ({ linkType, ... }); null = home page' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsObject()
  logoLink?: Record<string, unknown> | null;

  @ApiProperty({ required: false, nullable: true })
  @IsOptional() @IsInt() @Min(40) @Max(400)
  logoWidth?: number | null;

  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showNewsletter?: boolean;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) newsletterHeading?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) newsletterText?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showDefaultColumns?: boolean;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) shopColumnHeading?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) accountColumnHeading?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) blogLinkLabel?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) bgColor?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) textColor?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() blockLayout?: boolean;
  @ApiProperty({ required: false, enum: ['compact', 'normal', 'spacious'] }) @IsOptional() @IsIn(['compact', 'normal', 'spacious']) paddingY?: 'compact' | 'normal' | 'spacious';
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined && v !== '') @Matches(/^https:\/\//i, { message: 'Background image must be an https:// URL' }) @MaxLength(2048) bgImageUrl?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(0) @Max(85) bgOverlay?: number;
  @ApiProperty({ required: false, enum: ['left', 'center'] }) @IsOptional() @IsIn(['left', 'center']) align?: 'left' | 'center';
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(0) @Max(160) columnGap?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(0) @Max(160) rowGap?: number | null;
  @ApiProperty({ required: false, nullable: true, enum: ['start', 'center', 'end', 'between'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['start', 'center', 'end', 'between']) columnsJustify?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(10) @Max(32) headingSize?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(10) @Max(32) headingSizeMobile?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn([400, 500, 600, 700, 800]) headingWeight?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(11) @Max(24) linkSize?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(0) @Max(40) linkGap?: number | null;
  @ApiProperty({ required: false, nullable: true, enum: ['fade', 'underline', 'none'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['fade', 'underline', 'none']) linkHover?: string | null;
  @ApiProperty({ required: false, nullable: true, enum: ['start', 'center', 'end', 'stretch'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['start', 'center', 'end', 'stretch']) columnsAlign?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() headingUppercase?: boolean;
  @ApiProperty({ required: false, nullable: true, enum: ['plain', 'circle', 'square'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['plain', 'circle', 'square']) socialStyle?: 'plain' | 'circle' | 'square' | null;
  @ApiProperty({ required: false, nullable: true, enum: ['brand', 'custom'], description: 'Social icon colour: null = theme, brand = each platform\'s own colour, custom = socialCustomColor' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['brand', 'custom']) socialColor?: 'brand' | 'custom' | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) socialCustomColor?: string | null;
  @ApiProperty({ required: false, description: 'Fill the social buttons with the full colour (icon white/dark) instead of a soft tint' })
  @IsOptional() @IsBoolean() socialFilled?: boolean;
  @ApiProperty({ required: false, nullable: true, description: 'Width and height of one social icon button in px' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(24) @Max(72) socialSize?: number | null;

  /** Where the footer's own sections sit: above the footer panel (default) or below it. */
  @IsOptional() @IsIn(['above', 'below']) sectionsPosition?: 'above' | 'below';
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() newsletterTop?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() mobileAccordion?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showPolicyLinks?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showCurrency?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showBackToTop?: boolean;
  @ApiProperty({ required: false, description: "Show the 'Powered by Solvexo' link in the footer's bottom bar (default on)" }) @IsOptional() @IsBoolean() showPoweredBy?: boolean;
  @ApiProperty({ required: false, nullable: true, description: "Own wording for the bottom-bar credit link; null = 'Powered by Solvexo'" }) @IsOptional() @IsString() @MaxLength(1000) poweredByText?: string | null;
  @ApiProperty({ required: false, nullable: true, description: 'Where the credit link goes (https only); null = the Solvexo site' }) @ValidateIf((_, v) => v !== null && v !== undefined && v !== '') @Matches(/^https:\/\//i, { message: 'Link must be an https:// URL' }) @MaxLength(2048) poweredByUrl?: string | null;
  @ApiProperty({ required: false, nullable: true, enum: ['panel', 'full'], description: 'Rounded panel inside the page width, or edge to edge. null = theme default' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['panel', 'full']) footerShape?: 'panel' | 'full' | null;
  @ApiProperty({ required: false, enum: ['none', 'store', 'custom'], description: 'A big logo across the very bottom of the footer' })
  @IsOptional() @IsIn(['none', 'store', 'custom']) wordmarkSource?: 'none' | 'store' | 'custom';
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined && v !== '') @Matches(/^https:\/\//i, { message: 'Wordmark image must be an https:// URL' }) @MaxLength(2048) wordmarkUrl?: string | null;
  @ApiProperty({ required: false, description: 'Width of the big logo, 20-100 % of the footer' }) @IsOptional() @IsInt() @Min(20) @Max(100) wordmarkWidth?: number;
  @ApiProperty({ required: false, enum: ['classic', 'stacked'] }) @IsOptional() @IsIn(['classic', 'stacked']) bottomLayout?: 'classic' | 'stacked';
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(40) preset?: string | null;

  @ApiProperty({ required: false, type: [SectionInputDto], description: 'Extra sections shown with the header/footer (validated per type in the service)' })
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SectionInputDto)
  sections?: SectionInputDto[];
}
