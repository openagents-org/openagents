import { describe, expect, it } from 'vitest';
import { messages as en } from './i18n/messages/en-US';
import { messages as zh } from './i18n/messages/zh-CN';
import { translate } from './i18n/translate';
import { probeDetailLines, probeMessageText, probeReasonKey } from './probe-failure';

const TLS = 'TLS 连接建立失败（Client network socket disconnected before secure TLS connection was established）';
const PROXY = 'http_proxy=http://127.0.0.1:7897; HTTPS_PROXY=http://127.0.0.1:7897; NO_PROXY=localhost,127.0.0.1,::1; no_proxy=localhost,127.0.0.1,::1';

describe('probeReasonKey', () => {
  it('has words in both languages for the codes a device reports', () => {
    for (const code of ['timeout', 'network', 'not_logged_in', 'invalid_api_key', 'out_of_credit', 'region_blocked']) {
      const key = probeReasonKey(code);
      expect(key).not.toBe('agentHealth.reason.cliError');
      expect(translate(en, en, 'en-US', key)).not.toBe(key);
      expect(translate(zh, en, 'zh-CN', key)).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('reads an unknown or missing code as a plain run error', () => {
    for (const code of ['cli_error', 'something_new', 'constructor', '', null, undefined]) {
      expect(probeReasonKey(code)).toBe('agentHealth.reason.cliError');
    }
  });
});

describe('probeMessageText', () => {
  it('leaves out the proxy settings and request ids an older device still sends', () => {
    const text = probeMessageText(`${TLS} (proxy: ${PROXY} -> https://www.codebuddy.ai) ([REDACTED]/01a2327b-cf7a-7299-b878-9df74bda3971)`);
    expect(text).toBe(`${TLS} (via proxy -> https://www.codebuddy.ai)`);
  });

  it('handles a block whose start the device already cut off', () => {
    expect(probeMessageText(`…0.1:7897; ${PROXY} -> https://www.codebuddy.ai) (0123456789abcdef0123456789abcdef/01a2327b-cf7a-7299-b878-9df74bda3971)`))
      .toBe('…(via proxy -> https://www.codebuddy.ai)');
  });

  it('keeps everything else, a redacted key in a sentence included', () => {
    for (const text of [
      'Timed out after 120s',
      'HTTP 401: Incorrect API key provided: [REDACTED]',
      '…proxy: upstream unavailable (proxy: none)',
      'connect ECONNREFUSED 127.0.0.1:8400',
    ]) expect(probeMessageText(text)).toBe(text);
    expect(probeMessageText(null)).toBe('');
  });
});

it('lists the error, then at most three lines of advice', () => {
  expect(probeDetailLines({ message: 'Boom', guidance: ['a', 'b', 'c', 'd'] })).toEqual(['Boom', '→ a', '→ b', '→ c']);
  expect(probeDetailLines({ message: null })).toEqual([]);
});
