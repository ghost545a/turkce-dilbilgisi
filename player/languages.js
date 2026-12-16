// Languages the Player can translate Turkish subtitles into.
//   code    ISO 639-1 code (also what Chrome's Translator API expects)
//   opus    true when a small Helsinki-NLP English→language model exists as
//           Xenova/opus-mt-en-<code> (checked on Hugging Face; about 75 MB)
//   prefix  target-language token those multi-target models need in front of every line
//   nllb    FLORES-200 code for the direct Turkish→language NLLB model
//   rtl     written right to left
export const LANGUAGES = [
  { code: 'ar', name: 'Arabic', native: 'العربية', rtl: true, opus: true, prefix: '>>ara<< ', nllb: 'arb_Arab' },
  { code: 'es', name: 'Spanish', native: 'Español', opus: true, nllb: 'spa_Latn' },
  { code: 'fr', name: 'French', native: 'Français', opus: true, nllb: 'fra_Latn' },
  { code: 'de', name: 'German', native: 'Deutsch', opus: true, nllb: 'deu_Latn' },
  { code: 'ru', name: 'Russian', native: 'Русский', opus: true, nllb: 'rus_Cyrl' },
  { code: 'it', name: 'Italian', native: 'Italiano', opus: true, nllb: 'ita_Latn' },
  { code: 'pt', name: 'Portuguese', native: 'Português', nllb: 'por_Latn' },
  { code: 'nl', name: 'Dutch', native: 'Nederlands', opus: true, nllb: 'nld_Latn' },
  { code: 'sv', name: 'Swedish', native: 'Svenska', opus: true, nllb: 'swe_Latn' },
  { code: 'da', name: 'Danish', native: 'Dansk', opus: true, nllb: 'dan_Latn' },
  { code: 'fi', name: 'Finnish', native: 'Suomi', opus: true, nllb: 'fin_Latn' },
  { code: 'pl', name: 'Polish', native: 'Polski', nllb: 'pol_Latn' },
  { code: 'cs', name: 'Czech', native: 'Čeština', opus: true, nllb: 'ces_Latn' },
  { code: 'hu', name: 'Hungarian', native: 'Magyar', opus: true, nllb: 'hun_Latn' },
  { code: 'ro', name: 'Romanian', native: 'Română', opus: true, nllb: 'ron_Latn' },
  { code: 'bg', name: 'Bulgarian', native: 'Български', nllb: 'bul_Cyrl' },
  { code: 'el', name: 'Greek', native: 'Ελληνικά', nllb: 'ell_Grek' },
  { code: 'uk', name: 'Ukrainian', native: 'Українська', opus: true, nllb: 'ukr_Cyrl' },
  { code: 'he', name: 'Hebrew', native: 'עברית', rtl: true, nllb: 'heb_Hebr' },
  { code: 'fa', name: 'Persian', native: 'فارسی', rtl: true, nllb: 'pes_Arab' },
  { code: 'ur', name: 'Urdu', native: 'اردو', rtl: true, nllb: 'urd_Arab' },
  { code: 'hi', name: 'Hindi', native: 'हिन्दी', opus: true, nllb: 'hin_Deva' },
  { code: 'bn', name: 'Bengali', native: 'বাংলা', nllb: 'ben_Beng' },
  { code: 'zh', name: 'Chinese', native: '中文', opus: true, prefix: '>>cmn_Hans<< ', nllb: 'zho_Hans' },
  { code: 'ja', name: 'Japanese', native: '日本語', nllb: 'jpn_Jpan' },
  { code: 'ko', name: 'Korean', native: '한국어', nllb: 'kor_Hang' },
  { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia', opus: true, nllb: 'ind_Latn' },
  { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt', opus: true, prefix: '>>vie<< ', nllb: 'vie_Latn' },
];

export const ENGLISH = { code: 'en', name: 'English', native: 'English' };

const ALL = [ENGLISH, ...LANGUAGES];
export const getLanguage = (code) => ALL.find((l) => l.code === code) || null;
export const isRtl = (code) => Boolean(getLanguage(code)?.rtl);
export const languageName = (code) => getLanguage(code)?.name || code;
