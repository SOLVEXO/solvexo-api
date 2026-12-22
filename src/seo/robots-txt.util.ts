import { BadRequestException } from '@nestjs/common';

const DIRECTIVES = new Set(['user-agent', 'disallow', 'allow', 'sitemap', 'crawl-delay', 'host']);
export const ROBOTS_TXT_MAX = 5000;

export interface RobotsCheck {
  /** The text to save (CRLF turned into plain line breaks). */
  text: string;
  /** Things that are legal but probably not what the seller wants. */
  warnings: string[];
}

/**
 * Checks a seller-written robots.txt before it is saved. A broken file is served to search engines exactly as written, so a typo
 * can silently hide the whole store; every line must be a real directive.
 */
export function checkRobotsTxt(raw: unknown): RobotsCheck {
  if (typeof raw !== 'string') throw new BadRequestException('robots.txt must be text.');
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (text.length > ROBOTS_TXT_MAX) throw new BadRequestException(`robots.txt must be ${ROBOTS_TXT_MAX} characters or fewer.`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw new BadRequestException('robots.txt can only contain plain text.');
  if (/<\s*\/?\s*[a-z!]/i.test(text)) throw new BadRequestException('robots.txt is plain text, not HTML. Remove any < > tags.');

  const warnings: string[] = [];
  let sawAgent = false;
  let groupAgents: string[] = [];
  let lastWasRule = false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/#.*$/, '').trim();
    if (!line) continue;
    const at = i + 1;
    const colon = line.indexOf(':');
    if (colon < 1) throw new BadRequestException(`Line ${at}: "${line.slice(0, 40)}" is not a robots.txt rule. Write it as "Directive: value".`);
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!DIRECTIVES.has(name)) throw new BadRequestException(`Line ${at}: "${line.slice(0, colon).trim()}" is not a known directive. Use User-agent, Disallow, Allow, Sitemap or Crawl-delay.`);
    if (name === 'sitemap') {
      if (!/^https?:\/\/\S+$/i.test(value)) throw new BadRequestException(`Line ${at}: Sitemap must be a full web address starting with https://.`);
      continue;
    }
    if (name === 'user-agent') {
      if (!value) throw new BadRequestException(`Line ${at}: User-agent needs a name, for example "User-agent: *".`);
      groupAgents = lastWasRule ? [value] : [...groupAgents, value];
      sawAgent = true;
      lastWasRule = false;
      continue;
    }
    if (!sawAgent) throw new BadRequestException(`Line ${at}: put a "User-agent:" line before "${name}" so search engines know who the rule is for.`);
    lastWasRule = true;
    if (name === 'crawl-delay' && !/^\d+(\.\d+)?$/.test(value)) throw new BadRequestException(`Line ${at}: Crawl-delay must be a number of seconds.`);
    if ((name === 'disallow' || name === 'allow') && value && !value.startsWith('/') && !value.startsWith('*') && !value.startsWith('$')) {
      throw new BadRequestException(`Line ${at}: the path after ${name === 'disallow' ? 'Disallow' : 'Allow'} must start with /.`);
    }
    if (name === 'disallow' && value === '/' && groupAgents.some((a) => a === '*')) {
      warnings.push('This tells every search engine to stay away from your whole store. Your products will not appear in search results.');
    }
  }
  return { text, warnings };
}
