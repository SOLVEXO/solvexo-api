/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { BlockInputDto } from '../../common/dto/block-input.dto';
import { SectionInputDto } from '../../store-pages/dto/section-input.dto';

export class UpdateHeaderDto {
  @ApiProperty({ required: false, enum: ['store', 'custom'] })
  @IsOptional() @IsIn(['store', 'custom'])
  logoSource?: 'store' | 'custom';

  @ApiProperty({ required: false })
  @IsOptional() @IsString()
  customLogoUrl?: string;

  @ApiProperty({ required: false, nullable: true, description: 'Optional separate logo used while the header is see-through over the banner' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsString() @MaxLength(2000)
  transparentLogoUrl?: string | null;

  @ApiProperty({ required: false, enum: ['original', 'dark', 'light'], description: 'Recolour the logo on the normal (solid) header: as uploaded, black or white' })
  @IsOptional() @IsIn(['original', 'dark', 'light'])
  logoTone?: 'original' | 'dark' | 'light';

  @ApiProperty({ required: false, enum: ['original', 'dark', 'light'], description: 'Recolour the logo while the header is see-through' })
  @IsOptional() @IsIn(['original', 'dark', 'light'])
  transparentLogoTone?: 'original' | 'dark' | 'light';

  @ApiProperty({ required: false, nullable: true, description: 'Where the logo links to ({ linkType, ... }); null = home page' })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsObject()
  logoLink?: Record<string, unknown> | null;

  @ApiProperty({ required: false, type: [BlockInputDto], description: 'nav_link blocks only' })
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => BlockInputDto)
  blocks?: BlockInputDto[];

  @ApiProperty({ required: false, enum: ['left', 'center', 'right'] })
  @IsOptional() @IsIn(['left', 'center', 'right'])
  navAlignment?: string;

  @ApiProperty({ required: false, enum: ['standard', 'centered', 'split', 'inline'] })
  @IsOptional() @IsIn(['standard', 'centered', 'split', 'inline'])
  headerStyle?: string;

  @ApiProperty({ required: false, nullable: true, enum: ['left', 'center', 'right'] })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['left', 'center', 'right'])
  logoPosition?: 'left' | 'center' | 'right' | null;

  @ApiProperty({ required: false, nullable: true, enum: ['beside', 'below'] })
  @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['beside', 'below'])
  menuPosition?: 'beside' | 'below' | null;

  @ApiProperty({ required: false, nullable: true, description: 'A Menu id to render instead of `blocks` — pass null to detach and fall back to `blocks` again.' })
  @IsOptional() @IsString()
  menuId?: string | null;

  @ApiProperty({ required: false, nullable: true, description: 'Logo width in px (null = theme default)' })
  @IsOptional() @IsInt() @Min(40) @Max(400)
  logoWidth?: number | null;

  @ApiProperty({ required: false, nullable: true })
  @IsOptional() @IsInt() @Min(24) @Max(240)
  mobileLogoWidth?: number | null;

  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() sticky?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showSearch?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showAccount?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showWishlist?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showCart?: boolean;
  @ApiProperty({ required: false, nullable: true, description: "Id of one of the active theme's own icon sets (a short slug); unknown ids read as the theme default." })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @Matches(/^[a-z][a-z0-9_-]{0,31}$/, { message: 'iconSet must be a short lowercase slug' }) iconSet?: string | null;
  @ApiProperty({ required: false, enum: ['sm', 'md', 'lg'] }) @IsOptional() @IsIn(['sm', 'md', 'lg']) iconSize?: 'sm' | 'md' | 'lg';
  @ApiProperty({ required: false, enum: ['thin', 'regular', 'bold'] }) @IsOptional() @IsIn(['thin', 'regular', 'bold']) iconStroke?: 'thin' | 'regular' | 'bold';
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() iconTooltips?: boolean;
  @ApiProperty({ required: false, enum: ['none', 'below'] }) @IsOptional() @IsIn(['none', 'below']) iconLabels?: 'none' | 'below';
  @ApiProperty({ required: false, enum: ['theme', 'dark', 'light', 'brand'] }) @IsOptional() @IsIn(['theme', 'dark', 'light', 'brand']) iconTipStyle?: 'theme' | 'dark' | 'light' | 'brand';
  @ApiProperty({ required: false, enum: ['below', 'above'] }) @IsOptional() @IsIn(['below', 'above']) iconTipPosition?: 'below' | 'above';
  @ApiProperty({ required: false, nullable: true, maxLength: 30 }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) iconTipSearch?: string | null;
  @ApiProperty({ required: false, nullable: true, maxLength: 30 }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) iconTipAccount?: string | null;
  @ApiProperty({ required: false, nullable: true, maxLength: 30 }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) iconTipWishlist?: string | null;
  @ApiProperty({ required: false, nullable: true, maxLength: 30 }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) iconTipCart?: string | null;
  @ApiProperty({ required: false, enum: ['theme', 'light', 'dark', 'brand'] }) @IsOptional() @IsIn(['theme', 'light', 'dark', 'brand']) dropdownBg?: 'theme' | 'light' | 'dark' | 'brand';
  @ApiProperty({ required: false, enum: ['theme', 'square', 'soft', 'round'] }) @IsOptional() @IsIn(['theme', 'square', 'soft', 'round']) dropdownRadius?: 'theme' | 'square' | 'soft' | 'round';
  @ApiProperty({ required: false, enum: ['theme', 'none', 'soft', 'strong'] }) @IsOptional() @IsIn(['theme', 'none', 'soft', 'strong']) dropdownShadow?: 'theme' | 'none' | 'soft' | 'strong';
  @ApiProperty({ required: false, enum: ['theme', 'tint', 'underline', 'none'] }) @IsOptional() @IsIn(['theme', 'tint', 'underline', 'none']) dropdownHover?: 'theme' | 'tint' | 'underline' | 'none';
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showShopMenu?: boolean;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) shopMenuLabel?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() includePagesInNav?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showDefaultBlogLink?: boolean;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) blogLinkLabel?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) bgColor?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) textColor?: string | null;
  @ApiProperty({ required: false, enum: ['compact', 'normal', 'spacious'] }) @IsOptional() @IsIn(['compact', 'normal', 'spacious']) paddingY?: 'compact' | 'normal' | 'spacious';
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() showDivider?: boolean;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) dividerColor?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(0) @Max(80) headerPadPx?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsInt() @Min(0) @Max(80) headerPadPxMobile?: number | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) headerBgMobile?: string | null;
  @ApiProperty({ required: false, nullable: true, enum: ['none', 'soft', 'strong'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['none', 'soft', 'strong']) headerShadow?: string | null;
  @ApiProperty({ required: false, nullable: true, enum: ['off', 'always', 'scroll-up'] }) @ValidateIf((_, v) => v !== null && v !== undefined) @IsIn(['off', 'always', 'scroll-up']) stickyMode?: 'off' | 'always' | 'scroll-up' | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() transparentOnHome?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() transparentOnAllPages?: boolean;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) transparentTextColor?: string | null;
  @ApiProperty({ required: false, enum: ['sm', 'md', 'lg'] }) @IsOptional() @IsIn(['sm', 'md', 'lg']) navFontSize?: 'sm' | 'md' | 'lg';
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() navUppercase?: boolean;
  @ApiProperty({ required: false, enum: ['none', 'underline', 'pill'] }) @IsOptional() @IsIn(['none', 'underline', 'pill']) navHoverStyle?: 'none' | 'underline' | 'pill';
  @ApiProperty({ required: false, enum: ['icon', 'bar'] }) @IsOptional() @IsIn(['icon', 'bar']) searchStyle?: 'icon' | 'bar';
  @ApiProperty({ required: false, description: 'A choice the active theme offers for the search box position (a short slug such as icons, row, center).' })
  @IsOptional() @IsString() @Matches(/^[a-z][a-z0-9_-]{0,31}$/, { message: 'searchPosition must be a short lowercase slug' }) searchPosition?: string;
  @ApiProperty({ required: false, nullable: true, enum: ['left', 'center', 'right'] }) @IsOptional() @IsIn(['left', 'center', 'right']) iconsPosition?: 'left' | 'center' | 'right';
  @ApiProperty({ required: false, type: [String], description: 'Order of the header icons, e.g. search,account,wishlist,cart.' })
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsIn(['search', 'account', 'wishlist', 'cart'], { each: true }) iconsOrder?: string[];
  @ApiProperty({ required: false, nullable: true, enum: ['above', 'below'] }) @IsOptional() @IsIn(['above', 'below']) sectionsPosition?: 'above' | 'below';
  @ApiProperty({ required: false, nullable: true, enum: ['menu', 'right'] }) @IsOptional() @IsIn(['menu', 'right']) ctaPosition?: 'menu' | 'right';
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) ctaLabel?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined && v !== '') @Matches(/^(https?:\/\/\S+|\/(?!\/)\S*)$/i, { message: 'Button link must start with https://, http:// or /' }) @MaxLength(500) ctaLink?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() topBarEnabled?: boolean;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) topBarText?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(500) topBarPhone?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined && v !== '') @Matches(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: 'Top bar email is not a valid address' }) @MaxLength(500) topBarEmail?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) topBarBg?: string | null;
  @ApiProperty({ required: false, nullable: true }) @ValidateIf((_, v) => v !== null && v !== undefined) @Matches(/^#[0-9a-fA-F]{6}$/) topBarTextColor?: string | null;
  @ApiProperty({ required: false, description: 'Seller-built top-strip items (text / link / popup); validated in the service' })
  @IsOptional() @IsArray() topBarItems?: Record<string, unknown>[];
  @ApiProperty({ required: false, enum: ['sm', 'md', 'lg'] }) @IsOptional() @IsIn(['sm', 'md', 'lg']) topBarSize?: 'sm' | 'md' | 'lg';
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsInt() @Min(8) @Max(48) topBarFontSize?: number | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsInt() @Min(0) @Max(80) topBarPadY?: number | null;
  @ApiProperty({ required: false, enum: ['center', 'left', 'split'] }) @IsOptional() @IsIn(['center', 'left', 'split']) topBarMobileLayout?: 'center' | 'left' | 'split';
  @ApiProperty({ required: false, enum: ['shrink', 'wrap', 'truncate'] }) @IsOptional() @IsIn(['shrink', 'wrap', 'truncate']) topBarMobileText?: 'shrink' | 'wrap' | 'truncate';
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsInt() @Min(8) @Max(24) topBarMobileFontSize?: number | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsInt() @Min(0) @Max(40) topBarMobilePadY?: number | null;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() topBarMobileShowPhone?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() topBarMobileShowEmail?: boolean;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() topBarMobileHide?: boolean;
  @ApiProperty({ required: false, enum: ['scroll', 'wrap', 'more'] }) @IsOptional() @IsIn(['scroll', 'wrap', 'more']) menuOverflow?: 'scroll' | 'wrap' | 'more';
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(40) preset?: string | null;

  @ApiProperty({ required: false, type: [SectionInputDto], description: 'Extra sections shown with the header/footer (validated per type in the service)' })
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SectionInputDto)
  sections?: SectionInputDto[];
}
