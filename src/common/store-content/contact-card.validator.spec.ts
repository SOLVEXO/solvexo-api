import { BadRequestException } from '@nestjs/common';
import { validateContactCardSettings, validateContactFormLook, validateInfoItemBlock } from './contact-card.validator';
import { validateBlockSettings, validateSectionSettings } from './section-settings.validator';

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
    [{ cardRadius: 999 }],
    [{ cardBorderWidth: -1 }],
    [{ socialSize: 10 }],
    [{ socialShape: 'triangle' }],
    [{ cardShadow: 'huge' }],
    [{ showSocial: 'yes' }],
    [{ cardHeading: 'x'.repeat(81) }],
  ])('refuses a bad card setting %j', (s) => {
    expect(() => validateContactCardSettings(s as Record<string, unknown>)).toThrow(BadRequestException);
  });

  it.each([
    [{ infoWidth: 10 }],
    [{ infoWidth: 90 }],
    [{ infoPosition: 'top' }],
    [{ buttonBg: 'blue' }],
    [{ fieldBorderColor: '#fff' }],
    [{ labelSize: 40 }],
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
    expect(() => validateBlockSettings('info_item', { kind: 'phone', value: '+92 300 1234567' })).not.toThrow();
    expect(() => validateBlockSettings('info_item', { kind: 'phone', value: '' })).toThrow(BadRequestException);
  });
});
