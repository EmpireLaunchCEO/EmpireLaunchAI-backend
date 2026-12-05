/**
 * One spoken read of the committed script, laid onto a 1080x1920 still.
 *
 * This is the fixture the speech-accuracy number is measured on: the script is
 * committed (`temp/edit-speech-accuracy/script.txt`), so the reference transcript
 * is known exactly instead of guessed from a recording — fillers, a false start,
 * a pause, Etsy, a price, TikTok and a name all in it.
 *
 * The read is gpt-audio, as specified. On 2026-12-05 the OpenAI key the backend
 * service holds answered HTTP 401 `invalid_api_key` on /v1/models as well as on
 * chat/completions, so the script falls back to Google's TTS voice on the key we
 * do hold and SAYS SO — a fixture that silently changed voice would make the
 * accuracy number mean something different from what it claims.
 *
 * ONE paid call. Run:
 *   node --import tsx temp/edit-speech-accuracy-fixture.ts
 *
 * The OpenAI key is not in this checkout's .env: for a local run it is read from
 * /tmp/oaikey.txt (written by `railway run` from the backend service's own
 * environment). The deployed server reads its own environment.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const DIR = path.join(process.cwd(), 'temp', 'edit-speech-accuracy');
const SCRIPT = path.join(DIR, 'script.txt');
const AUDIO = path.join(DIR, 'read.wav');
const STILL = path.join(DIR, 'still.png');
const CLIP = path.join(DIR, 'clip.mp4');

const READ_INSTRUCTION =
  'Read this aloud exactly as written, word for word, at a natural speaking pace. ' +
  'Keep every um and uh, keep the false start, keep the pauses. Do not add, skip or reorder a single word.';

function loadEnv(): void {
  try { process.loadEnvFile(path.join(process.cwd(), '.env')); } catch { /* no .env is fine */ }
  if (!process.env.OPENAI_API_KEY) {
    try {
      const key = fs.readFileSync('/tmp/oaikey.txt', 'utf8').trim();
      if (key && key !== 'MISSING') process.env.OPENAI_API_KEY = key;
    } catch { /* nothing to fall back to */ }
  }
}

/** gpt-audio on the OpenAI key. Returns the audio bytes, or throws with the cause. */
async function readWithGptAudio(script: string): Promise<{ bytes: Buffer; engine: string }> {
  const key = process.env.OPENAI_API_KEY || '';
  if (!key) throw new Error('no OPENAI_API_KEY in this environment');

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-audio',
      modalities: ['text', 'audio'],
      audio: { voice: 'sage', format: 'wav' },
      messages: [{ role: 'user', content: `${READ_INSTRUCTION}\n\n${script}` }],
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`gpt-audio answered HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  const data = body?.choices?.[0]?.message?.audio?.data;
  if (!data) throw new Error(`gpt-audio answered 200 with no audio: ${JSON.stringify(body).slice(0, 200)}`);
  return { bytes: Buffer.from(data as string, 'base64'), engine: 'gpt-audio (voice=sage)' };
}

/** Google TTS on the key the backend already holds for speech. 24kHz PCM → WAV. */
async function readWithGeminiTts(script: string): Promise<{ bytes: Buffer; engine: string }> {
  const key = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '';
  if (!key) throw new Error('no GOOGLE_API_KEY in this environment');
  const model = 'gemini-2.5-flash-preview-tts';
  const voice = 'Kore';

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: `${READ_INSTRUCTION}\n\n${script}` }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`${model} answered HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  const part = (body?.candidates?.[0]?.content?.parts || []).find((p: any) => p?.inlineData?.data);
  if (!part) throw new Error(`${model} answered 200 with no audio`);
  const pcm = Buffer.from(part.inlineData.data as string, 'base64');
  const rate = Number(/rate=(\d+)/.exec(String(part.inlineData.mimeType))?.[1] || 24000);

  // Wrap the raw PCM in a WAV header so every tool downstream reads it.
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);          // PCM
  header.writeUInt16LE(1, 22);          // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);   // byte rate
  header.writeUInt16LE(2, 32);          // block align
  header.writeUInt16LE(16, 34);         // bits
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return { bytes: Buffer.concat([header, pcm]), engine: `${model} (voice=${voice})` };
}

async function main(): Promise<void> {
  loadEnv();
  if (!fs.existsSync(SCRIPT)) throw new Error(`the script is not on disk: ${SCRIPT}`);
  const script = fs.readFileSync(SCRIPT, 'utf8');
  console.log(`[fixture] script: ${script.trim().split(/\s+/).length} words`);

  let read: { bytes: Buffer; engine: string };
  try {
    read = await readWithGptAudio(script);
    console.log(`[fixture] read by ${read.engine}`);
  } catch (err: any) {
    console.error(`[fixture] gpt-audio could not read the script: ${err?.message || err}`);
    read = await readWithGeminiTts(script);
    console.log(`[fixture] read by ${read.engine} instead — the OpenAI key on this server is rejected`);
  }
  fs.writeFileSync(AUDIO, read.bytes);
  console.log(`[fixture] audio: ${AUDIO} (${read.bytes.length} bytes)`);

  // A 1080x1920 still — a talking-head frame stand-in, not a picture of anything.
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'gradients=s=1080x1920:c0=0x1b2a41:c1=0x0b1220:d=1',
    '-frames:v', '1', STILL,
  ], { timeout: 120000 });

  // Still + the one read → a real 1080x1920 30fps clip with one audio stream.
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-loop', '1', '-i', STILL, '-i', AUDIO,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-ar', '44100',
    '-shortest', CLIP,
  ], { timeout: 180000 });

  const probe = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate',
    '-of', 'json', CLIP,
  ], { encoding: 'utf8' });
  console.log(`[fixture] clip: ${CLIP}`);
  console.log(probe.trim());
}

main().catch((err) => {
  console.error(`[fixture] FAILED: ${err?.message || err}`);
  process.exit(1);
});
