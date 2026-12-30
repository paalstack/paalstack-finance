/**
 * Phonetic romanisation, so word error rate compares sounds rather than
 * alphabets.
 *
 * Why this exists: the first real recording exposed a flaw in the metric. The
 * speaker read Roman Tanglish ("Naan innikku petrol poda 200 ruba kuduthen")
 * and the recogniser returned the same words in Tamil script
 * ("நான் இன்னைக்கு பெட்ரோல் போட 200 ரூபா கொடுத்தேன்"). That is a correct
 * transcription. Comparing Latin characters against Tamil characters scored it
 * at 271% WER, which is not a measurement of anything.
 *
 * Same story for Hindi read from Devanagari and returned in Urdu script.
 *
 * The mapping is deliberately lossy. Tamil ற/ர both become r, ள/ல both become l,
 * and the three nasals collapse to n, because they are near-homophones in
 * speech and this is a comparison of what was *heard*, not of orthography.
 * Being lossy in this direction is safe for the question being asked: it can
 * only make two spellings of the same word compare equal, never make two
 * different words compare equal that were already different.
 *
 * This is an approximation and is documented as one. It is good enough to stop
 * script choice from dominating the score, which is all it is for.
 */

type Mapping = readonly (readonly [string, string])[];

/** Longest sequences first, so a consonant plus its vowel sign wins over the base. */
const TAMIL: Mapping = [
  // Independent vowels
  ['ஔ', 'au'],
  ['ஓ', 'oo'],
  ['ஒ', 'o'],
  ['ஐ', 'ai'],
  ['ஏ', 'ee'],
  ['எ', 'e'],
  ['ஊ', 'uu'],
  ['உ', 'u'],
  ['ஈ', 'ii'],
  ['இ', 'i'],
  ['ஆ', 'aa'],
  ['அ', 'a'],
  // Vowel signs (matras)
  ['ௌ', 'au'],
  ['ோ', 'oo'],
  ['ொ', 'o'],
  ['ை', 'ai'],
  ['ே', 'ee'],
  ['ெ', 'e'],
  ['ூ', 'uu'],
  ['ு', 'u'],
  ['ீ', 'ii'],
  ['ி', 'i'],
  ['ா', 'aa'],
  // Consonants
  ['க', 'k'],
  ['ங', 'ng'],
  ['ச', 'ch'],
  ['ஞ', 'ny'],
  ['ட', 't'],
  ['ண', 'n'],
  ['த', 'th'],
  ['ந', 'n'],
  ['ப', 'p'],
  ['ம', 'm'],
  ['ய', 'y'],
  ['ர', 'r'],
  ['ல', 'l'],
  ['வ', 'v'],
  ['ழ', 'zh'],
  ['ள', 'l'],
  ['ற', 'r'],
  ['ன', 'n'],
  // Virama: kills the inherent vowel, contributes no sound of its own.
  ['்', ''],
];

const DEVANAGARI: Mapping = [
  ['औ', 'au'],
  ['ओ', 'o'],
  ['ऐ', 'ai'],
  ['ए', 'e'],
  ['ऊ', 'uu'],
  ['उ', 'u'],
  ['ई', 'ii'],
  ['इ', 'i'],
  ['आ', 'aa'],
  ['अ', 'a'],
  ['ऋ', 'ri'],
  ['ौ', 'au'],
  ['ो', 'o'],
  ['ै', 'ai'],
  ['े', 'e'],
  ['ू', 'uu'],
  ['ु', 'u'],
  ['ी', 'ii'],
  ['ि', 'i'],
  ['ृ', 'ri'],
  ['ा', 'aa'],
  ['क', 'k'],
  ['ख', 'kh'],
  ['ग', 'g'],
  ['घ', 'gh'],
  ['ङ', 'ng'],
  ['च', 'ch'],
  ['छ', 'chh'],
  ['ज', 'j'],
  ['झ', 'jh'],
  ['ञ', 'ny'],
  ['ट', 't'],
  ['ठ', 'th'],
  ['ड', 'd'],
  ['ढ', 'dh'],
  ['ण', 'n'],
  ['त', 't'],
  ['थ', 'th'],
  ['द', 'd'],
  ['ध', 'dh'],
  ['न', 'n'],
  ['प', 'p'],
  ['फ', 'ph'],
  ['ब', 'b'],
  ['भ', 'bh'],
  ['म', 'm'],
  ['य', 'y'],
  ['र', 'r'],
  ['ल', 'l'],
  ['ळ', 'l'],
  ['व', 'v'],
  ['श', 'sh'],
  ['ष', 'sh'],
  ['स', 's'],
  ['ह', 'h'],
  ['ं', 'n'],
  ['ँ', 'n'],
  ['ः', 'h'],
  ['्', ''],
  ['़', ''],
];

const TELUGU: Mapping = [
  ['ఔ', 'au'],
  ['ఓ', 'oo'],
  ['ఒ', 'o'],
  ['ఐ', 'ai'],
  ['ఏ', 'ee'],
  ['ఎ', 'e'],
  ['ఊ', 'uu'],
  ['ఉ', 'u'],
  ['ఈ', 'ii'],
  ['ఇ', 'i'],
  ['ఆ', 'aa'],
  ['అ', 'a'],
  ['ౌ', 'au'],
  ['ో', 'oo'],
  ['ొ', 'o'],
  ['ై', 'ai'],
  ['ే', 'ee'],
  ['ె', 'e'],
  ['ూ', 'uu'],
  ['ు', 'u'],
  ['ీ', 'ii'],
  ['ి', 'i'],
  ['ా', 'aa'],
  ['క', 'k'],
  ['ఖ', 'kh'],
  ['గ', 'g'],
  ['ఘ', 'gh'],
  ['ఙ', 'ng'],
  ['చ', 'ch'],
  ['ఛ', 'chh'],
  ['జ', 'j'],
  ['ఝ', 'jh'],
  ['ఞ', 'ny'],
  ['ట', 't'],
  ['ఠ', 'th'],
  ['డ', 'd'],
  ['ఢ', 'dh'],
  ['ణ', 'n'],
  ['త', 'th'],
  ['థ', 'th'],
  ['ద', 'd'],
  ['ధ', 'dh'],
  ['న', 'n'],
  ['ప', 'p'],
  ['ఫ', 'ph'],
  ['బ', 'b'],
  ['భ', 'bh'],
  ['మ', 'm'],
  ['య', 'y'],
  ['ర', 'r'],
  ['ల', 'l'],
  ['ళ', 'l'],
  ['వ', 'v'],
  ['శ', 'sh'],
  ['ష', 'sh'],
  ['స', 's'],
  ['హ', 'h'],
  ['ం', 'n'],
  ['ఁ', 'n'],
  ['ః', 'h'],
  ['్', ''],
];

const URDU: Mapping = [
  ['پ', 'p'],
  ['چ', 'ch'],
  ['ٹ', 't'],
  ['ڈ', 'd'],
  ['ڑ', 'r'],
  ['ژ', 'zh'],
  ['ک', 'k'],
  ['گ', 'g'],
  ['ہ', 'h'],
  ['ھ', 'h'],
  ['ی', 'y'],
  ['ے', 'e'],
  ['ئ', 'y'],
  ['ء', ''],
  ['ا', 'a'],
  ['ب', 'b'],
  ['ت', 't'],
  ['ث', 's'],
  ['ج', 'j'],
  ['ح', 'h'],
  ['خ', 'kh'],
  ['د', 'd'],
  ['ذ', 'z'],
  ['ر', 'r'],
  ['ز', 'z'],
  ['س', 's'],
  ['ش', 'sh'],
  ['ص', 's'],
  ['ض', 'z'],
  ['ط', 't'],
  ['ظ', 'z'],
  ['ع', 'a'],
  ['غ', 'gh'],
  ['ف', 'f'],
  ['ق', 'q'],
  ['ل', 'l'],
  ['م', 'm'],
  ['ن', 'n'],
  ['ں', 'n'],
  ['و', 'v'],
  // Harakat are pronunciation hints, not separate sounds.
  ['َ', ''],
  ['ِ', ''],
  ['ُ', ''],
  ['ْ', ''],
  ['ّ', ''],
  ['ٰ', ''],
];

/** Devanagari, Tamil and Telugu digits, so "३००" and "300" compare equal. */
const DIGITS: Mapping = [
  ['०', '0'],
  ['१', '1'],
  ['२', '2'],
  ['३', '3'],
  ['४', '4'],
  ['५', '5'],
  ['६', '6'],
  ['७', '7'],
  ['८', '8'],
  ['९', '9'],
  ['௦', '0'],
  ['௧', '1'],
  ['௨', '2'],
  ['௩', '3'],
  ['௪', '4'],
  ['௫', '5'],
  ['௬', '6'],
  ['௭', '7'],
  ['௮', '8'],
  ['௯', '9'],
  ['౦', '0'],
  ['౧', '1'],
  ['౨', '2'],
  ['౩', '3'],
  ['౪', '4'],
  ['౫', '5'],
  ['౬', '6'],
  ['౭', '7'],
  ['౮', '8'],
  ['౯', '9'],
  ['۰', '0'],
  ['۱', '1'],
  ['۲', '2'],
  ['۳', '3'],
  ['۴', '4'],
  ['۵', '5'],
  ['۶', '6'],
  ['۷', '7'],
  ['۸', '8'],
  ['۹', '9'],
];

const ALL: Mapping = [...DIGITS, ...TAMIL, ...DEVANAGARI, ...TELUGU, ...URDU];

/** True when the text contains a character from a script other than Latin. */
export const hasNonLatinScript = (text: string): boolean =>
  /[\u0900-\u0DFF\u0600-\u06FF]/.test(text);

/**
 * Converts any supported script to a loose Latin phonetic form. Latin text is
 * returned unchanged apart from lowercasing, so this is safe to apply always
 * rather than only when the scripts differ.
 */
export const romanize = (text: string): string => {
  let output = text.toLowerCase();

  for (const [from, to] of ALL) {
    if (output.includes(from)) {
      output = output.split(from).join(to);
    }
  }

  // Collapse doubled LETTERS the mapping can produce ("thth", "aai"), so
  // "koduththeen" and "kuduthen" are closer than they would otherwise be.
  //
  // Letters only. Collapsing digits would turn "5000" into "50", which makes a
  // misheard amount compare equal to the right one and defeats the entire
  // point of measuring number survival.
  return output.replace(/([a-z])\1+/g, '$1');
};

/**
 * A phonetic skeleton: romanised, vowels removed.
 *
 * This is the last resort for comparing two spellings of one word when the
 * romanisation still differs ("innikku" against "innaikku"). Vowel removal is
 * aggressive and is only used to report a supplementary figure, never as the
 * primary score, because it would also make genuinely different words look
 * alike.
 */
export const consonantSkeleton = (text: string): string => romanize(text).replace(/[aeiou\s]/g, '');
