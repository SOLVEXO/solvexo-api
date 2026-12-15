import { BadRequestException } from '@nestjs/common';
import { validateContactCardSettings, validateContactFormLook, validateInfoItemBlock } from './contact-card.validator';
import { SECTION_ALLOWED_BLOCK_TYPES, validateBlockSettings, validateSectionSettings } from './section-settings.validator';

describe('contact sections own their social links', () => {
  it('lets contact_form and contact_info hold social_link blocks next to info lines', () => {
    expect(SECTION_ALLOWED_BLOCK_TYPES.contact_form).toEqual(expect.arrayContaining(['info_item', 'social_link']));
    expect(SECTION_ALLOWED_BLOCK_TYPES.contact_info).toEqual(expect.arrayContaining(['info_item', 'social_link']));
  });
});

describe('contact card + form look settings', () => {
  it('accepts a full, valid card and form look', () => {
    expect(() => validateContactCardSettings({
      cardHeading: 'Get in touch', cardText: 'Hello', showSocial: true, showIcons: true, socialShape: 'circle', socialColor: 'custom',
      socialCustomColor: '#112233', socialFilled: true, socialSize: 40, iconColor: '#111111', cardBg: '#f4f4f4', cardTextColor: '#000000',
      cardBorderColor: '#dddddd', cardBorderWidth: 1, cardRadius: 16, cardPadding: 28, cardHeadingSize: 30, cardShadow: 'soft',
    })).not.toThrow();
    expect(() => validateContactFormLook({
      showInfo: true, infoPosition: 'left', infoWidth: 40, layoutGap: 24, formBg: '#ffffff', formBorderColor: '#eeeeee', formBorderWidth: 1,
      formRadius: 12, formPadding: 24, fieldBg: '#ffffff', fieldBorderColor: '#cccccc', fieldRadius: 8, labelColor: '#222222', labelSize: 14,
      buttonBg: '#0b3c78', buttonColor: '#ffffff', buttonRadius: 8, buttonFull: true,
    })).not.toThrow();
  });

  it('treats empty values as "use the theme look"', () => {
    expect(() => validateContactCardSettings({ socialColor: '', socialShape: '', cardBg: '', cardShadow: '' })).not.toThrow();
    expect(() => validateContactFormLook({ formBg: '', buttonBg: null, infoWidth: null })).not.toThrow();
  });

  it.each([
    [{ cardBg: 'red' }],
    [{ cardBg: 'url(javascript:alert(1))' }],
    [{ socialCustomColor: '#12345' }],
    [{ cardRadius: 301 }],
    [{ cardHeadingSize: 7 }],
    [{ formHeadingSize: 7 }],
    [{ cardHeadingSize: 201 }],
    [{ eyebrowSize: 5 }],
    [{ eyebrowUpper: 'yes' }],
    [{ cardHeadingColor: 'red' }],
    [{ iconStyle: 'hexagon' }],
    [{ iconBg: '#12' }],
    [{ dividerWidth: 0 }],
    [{ itemGap: 500 }],
    [{ cardBorderWidth: -1 }],
    [{ socialSize: 11 }],
    [{ socialShape: 'triangle' }],
    [{ cardShadow: 'huge' }],
    [{ showSocial: 'yes' }],
    [{ cardHeading: 'x'.repeat(81) }],
  ])('refuses a bad card setting %j', (s) => {
    expect(() => validateContactCardSettings(s as Record<string, unknown>)).toThrow(BadRequestException);
  });

  it.each([
    [{ infoWidth: 9 }],
    [{ infoWidth: 91 }],
    [{ layoutAlign: 'diagonal' }],
    [{ layoutGap: 401 }],
    [{ infoPosition: 'top' }],
    [{ buttonBg: 'blue' }],
    [{ fieldBorderColor: '#fff' }],
    [{ labelSize: 49 }],
    [{ buttonFull: 'true' }],
  ])('refuses a bad form look %j', (s) => {
    expect(() => validateContactFormLook(s as Record<string, unknown>)).toThrow(BadRequestException);
  });

  it('checks each info line', () => {
    expect(() => validateInfoItemBlock({ kind: 'address', value: '101 Business Plaza' })).not.toThrow();
    expect(() => validateInfoItemBlock({ kind: 'email', value: 'info@shop.com' })).not.toThrow();
    expect(() => validateInfoItemBlock({ kind: 'website', value: 'https://shop.com' })).not.toThrow();
    expect(() => validateInfoItemBlock({ kind: 'address', value: '' })).toThrow(BadRequestException);
    expect(() => validateInfoItemBlock({ kind: 'email', value: 'not-an-email' })).toThrow(BadRequestException);
    expect(() => validateInfoItemBlock({ kind: 'website', value: 'javascript:alert(1)' })).toThrow(BadRequestException);
    expect(() => validateInfoItemBlock({ kind: 'fax', value: '1' })).toThrow(BadRequestException);
    expect(() => validateInfoItemBlock({ kind: 'phone', value: 'x'.repeat(301) })).toThrow(BadRequestException);
  });

  it('is wired into the section and block validators', () => {
    expect(() => validateSectionSettings('contact_info', { cardHeading: 'Hi', cardBg: '#ffffff' })).not.toThrow();
    expect(() => validateSectionSettings('contact_info', { cardBg: 'red' })).toThrow(BadRequestException);
    expect(() => validateSectionSettings('contact_form', { showInfo: true, infoWidth: 99 })).toThrow(BadRequestException);
    expect(() => validateSectionSettings('contact_form', { showInfo: true, infoWidth: 15, layoutGap: 300, layoutAlign: 'center', formHeadingSize: 120 })).not.toThrow();
    expect(() => validateSectionSettings('contact_info', { cardEyebrow: 'CONTACT INFO', eyebrowSize: 14, eyebrowWeight: 700, eyebrowTracking: 2, eyebrowUpper: false, cardHeadingColor: '#1a1a3a', cardHeadingWeight: 800, iconStyle: 'square', iconBg: '#468478', iconSize: 22, iconBoxSize: 60, iconBoxRadius: 6, showDividers: true, dividerColor: '#e5e5e5', dividerWidth: 1, itemGap: 24, itemValueSize: 16, itemLabelSize: 20, cardTextSize: 16, cardHeadingSize: 120, cardRadius: 200 })).not.toThrow();
    expect(() => validateBlockSettings('info_item', { kind: 'phone', value: '+92 300 1234567' })).not.toThrow();
    expect(() => validateBlockSettings('info_item', { kind: 'phone', value: '' })).toThrow(BadRequestException);
  });
});
