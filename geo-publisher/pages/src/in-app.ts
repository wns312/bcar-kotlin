// Only send a fixed service code to the page. An app can open links from many
// origins, so this is weaker evidence than a tag, click ID, or referring host.
const apps: [string, string, RegExp?][] = [
  ["kakaotalk", "com.kakao.talk", /\bKAKAOTALK(?:[ /]\d|\b)/i],
  ["kakaostory", "com.kakao.story", /\bKAKAOSTORY\b/i],
  ["naver", "com.nhn.android.search", /\bNAVER(?:\(inapp|APP\b|\/\d)/i],
  ["naver_cafe", "com.nhn.android.navercafe"],
  ["naver_blog", "com.nhn.android.blog"],
  ["daum", "net.daum.android.daum", /\bDaumApps?\b/i],
  ["band", "com.nhn.android.band", /\bBAND\/\d/i],
  ["daangn", "com.towneers.www"],
  ["google", "com.google.android.googlequicksearchbox", /\bGSA\/\d/i],
  ["youtube", "com.google.android.youtube", /\bYouTube\/\d/i],
  ["instagram", "com.instagram.android", /\bInstagram[ /]\d/i],
  ["facebook", "com.facebook.katana", /\b(?:FBAN|FBAV|FB_IAB)\//i],
  ["line", "jp.naver.line.android", /\bLine\/\d/i],
  ["wechat", "com.tencent.mm", /\bMicroMessenger\/\d/i],
  ["tiktok", "com.zhiliaoapp.musically", /\b(?:TikTok|musical_ly)[ /]\d/i],
  ["x", "com.twitter.android", /\bTwitter(?:Android| for iPhone)\b/i],
  ["telegram", "org.telegram.messenger"],
  ["whatsapp", "com.whatsapp"],
  ["chatgpt", "com.openai.chatgpt", /\bChatGPT\/\d/i],
  ["perplexity", "ai.perplexity.app"],
  ["claude", "com.anthropic.claude"],
];

export const appChannels = new Set(apps.map(([channel]) => channel));

export function inAppSource(headers: Headers): string | undefined {
  const referrer = /^android-app:\/\/([a-z0-9._]+)(?:\/|$)/i.exec(headers.get("Referer") ?? "");
  const packageName = (referrer?.[1] ?? headers.get("X-Requested-With"))?.toLowerCase();
  const exact = packageName && apps.find(([, id]) => id === packageName);
  if (exact) return exact[0];
  const ua = headers.get("User-Agent") ?? "";
  return apps.find(([, , token]) => token?.test(ua))?.[0];
}
