/**
 * Voice control asks before it sends anything it was not shown first: a reply
 * spoken at a tile, or a new thread. This reads the spoken answer to that
 * question. The short answers are matched here rather than left to the speech
 * server, which reads a bare "yes" or "确认" as something to type or drop.
 */
const YES = ['send', 'send it', 'send that', 'yes', 'yes send it', 'yes send', 'yeah', 'yep', 'ok', 'okay', 'confirm', 'go ahead', 'do it', 'sure',
  '发送', '发', '发吧', '发出去', '发送吧', '确认', '确定', '好', '好的', '可以', '是', '是的', '对', '行', '嗯'];
const NO = ['cancel', 'cancel it', 'cancel that', 'no', 'nope', 'no dont', 'dont', 'dont send', 'dont send it', 'never mind', 'nevermind', 'stop', 'forget it', 'discard',
  '取消', '不', '不要', '不发', '不要发', '不用', '不用了', '算了', '别发', '别发了', '不是'];

const plain = (said: string) => said.toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function spokenAnswer(said: string): 'yes' | 'no' | null {
  const words = plain(said);
  if (!words) return null;
  if (YES.includes(words)) return 'yes';
  if (NO.includes(words)) return 'no';
  return null;
}
