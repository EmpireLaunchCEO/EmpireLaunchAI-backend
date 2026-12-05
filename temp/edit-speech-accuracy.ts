/**
 * The real transcriber, on the committed script's own clip, scored.
 *
 * Runs the SAME path a real EDIT request takes — audioAnalyzer extracts the
 * sound, TranscriptionService asks every engine we hold — and then scores the
 * answer against `script.txt` with `src/services/speechAccuracy.ts`.
 *
 * Prints: engine · words · speech-seconds · WER · S/D/I · recall/precision, and
 * the words the engine lost, so the defect is named and not just numbered.
 *
 * Run: node --import tsx temp/edit-speech-accuracy.ts
 */
import fs from 'fs';
import path from 'path';

import { audioAnalyzer } from '../src/services/audioAnalyzer.js';
import {
  TranscriptionService,
  measureAudioSpeech,
} from '../src/services/transcriptionService.js';
import {
  wordErrorRate,
  missingWords,
  substitutedPairs,
  formatWordErrorRate,
} from '../src/services/speechAccuracy.js';

const DIR = path.join(process.cwd(), 'temp', 'edit-speech-accuracy');
const CLIP = path.join(DIR, 'clip.mp4');
const SCRIPT = path.join(DIR, 'script.txt');

function loadEnv(): void {
  try { process.loadEnvFile(path.join(process.cwd(), '.env')); } catch { /* no .env is fine */ }
  if (!process.env.OPENAI_API_KEY) {
    try {
      const key = fs.readFileSync('/tmp/oaikey.txt', 'utf8').trim();
      if (key && key !== 'MISSING') process.env.OPENAI_API_KEY = key;
    } catch { /* nothing to fall back to */ }
  }
}

async function main(): Promise<void> {
  loadEnv();
  if (!fs.existsSync(CLIP)) throw new Error(`the fixture clip is not on disk — run temp/edit-speech-accuracy-fixture.ts first: ${CLIP}`);
  const script = fs.readFileSync(SCRIPT, 'utf8');

  const audio = await audioAnalyzer.extractAudioDetailed(CLIP);
  if (!audio.ok) throw new Error(`audio could not be extracted: ${audio.detail}`);

  try {
    const measurement = measureAudioSpeech(audio.path);
    const outcome = await new TranscriptionService().transcribeDetailed(audio.path);
    if (!outcome.ok) throw new Error(`no engine could read the clip (${outcome.reason}): ${outcome.detail}`);

    const { words, fullText, engine } = outcome.result;
    const alignment = wordErrorRate(script, fullText);
    const lost = missingWords(alignment);
    const pairs = substitutedPairs(alignment);

    // Do the timings land inside the audio? A word that ends after the clip does
    // is a time the cutter and the captions will act on and no frame exists for.
    const audioSeconds = measurement.durationSeconds;
    const pastEnd = words.filter(w => w.end > audioSeconds + 0.05);
    const lastEnd = words.length ? words[words.length - 1].end : 0;

    console.log('');
    console.log('── EDIT speech accuracy ────────────────────────────────────────');
    console.log(`engine            ${engine}`);
    console.log(`words returned    ${words.length} (${words.length ? `${words[0].start.toFixed(2)}s → ${lastEnd.toFixed(2)}s` : 'none'})`);
    console.log(`speech in the clip ${measurement.speechSeconds.toFixed(2)}s of ${measurement.durationSeconds.toFixed(2)}s (${measurement.silentSeconds.toFixed(2)}s of silence)`);
    console.log(`words spoken       ${alignment.referenceWords}`);
    console.log(formatWordErrorRate(alignment));
    console.log(`S / D / I          ${alignment.substitutions} / ${alignment.deletions} / ${alignment.insertions}`);
    console.log('');
    console.log(`spoken but never returned (${lost.length}): ${lost.join(' ') || 'none'}`);
    console.log(`heard instead (${pairs.length}): ${pairs.map(([a, b]) => `${a}→${b}`).join(' ') || 'none'}`);
    console.log('');
    console.log(`timing            last word ends at ${lastEnd.toFixed(2)}s, the audio ends at ${audioSeconds.toFixed(2)}s ` +
      `(${pastEnd.length} word(s) past the end${pastEnd.length ? `: "${pastEnd[0].text}" at ${pastEnd[0].end.toFixed(2)}s` : ''})`);
    console.log('');
    console.log(`engine text: ${fullText.trim()}`);
    console.log('────────────────────────────────────────────────────────────────');

    // Kept on disk so the timing shape can be read without paying for the call again.
    const dump = path.join(DIR, 'result.json');
    fs.writeFileSync(dump, JSON.stringify({
      engine, words, fullText, measurement,
      alignment: { ...alignment, reference: undefined, hypothesis: undefined },
      lost, pairs, pastEndWords: pastEnd.length, audioSeconds, lastEnd,
    }, null, 2));
    console.log(`full word timings: ${dump}`);
  } finally {
    audioAnalyzer.cleanup(audio.path);
  }
}

main().catch((err) => {
  console.error(`[accuracy] FAILED: ${err?.message || err}`);
  process.exit(1);
});
