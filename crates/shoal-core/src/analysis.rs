//! Text analysis shared by BM25 indexing and querying.
//!
//! The same function runs over document text and query text, so any
//! normalization applied here is symmetric and needs no re-indexing.
//!
//! Pipeline, per token:
//! 1. Split on any non-alphanumeric character (Unicode-aware).
//! 2. Lowercase.
//! 3. Fold Latin diacritics (`fotocromático` → `fotocromatico`, `niño` → `nino`).
//! 4. Light Spanish stemming (on by default): strips plural `-s`/`-es`,
//!    `-ces` → `-z`, and a final gender/number vowel, so that
//!    `monturas`, `montura`, `redondo` and `redondas` match each other.
//!    Spanish function words (`de`, `la`, `para`…) are dropped so they do not
//!    outweigh the words that matter (`lentes de sol`).
//!
//! Stemming can be switched off with the environment variable
//! `SHOAL_TEXT_STEMMER=none` (read once at first use). Diacritic folding is
//! always on.

use std::sync::OnceLock;

/// Which stemmer to apply after normalization.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stemmer {
    /// No stemming: only lowercasing and diacritic folding.
    None,
    /// Light Spanish stemmer (plurals and final vowel).
    SpanishLight,
}

impl Stemmer {
    fn from_env() -> Stemmer {
        match std::env::var("SHOAL_TEXT_STEMMER")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "none" | "off" | "false" | "0" => Stemmer::None,
            _ => Stemmer::SpanishLight,
        }
    }
}

fn configured_stemmer() -> Stemmer {
    static STEMMER: OnceLock<Stemmer> = OnceLock::new();
    *STEMMER.get_or_init(Stemmer::from_env)
}

/// Analyze text with the process-wide configuration (see module docs).
pub fn analyze(s: &str) -> Vec<String> {
    analyze_with(s, configured_stemmer())
}

/// Analyze text with an explicit stemmer. Used by tests and callers that need
/// a fixed configuration.
pub fn analyze_with(s: &str, stemmer: Stemmer) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                fold_into(lc, &mut current);
            }
        } else if !current.is_empty() {
            out.extend(finish(std::mem::take(&mut current), stemmer));
        }
    }
    if !current.is_empty() {
        out.extend(finish(current, stemmer));
    }
    out
}

fn finish(token: String, stemmer: Stemmer) -> Option<String> {
    match stemmer {
        Stemmer::None => Some(token),
        Stemmer::SpanishLight if is_spanish_stopword(&token) => None,
        Stemmer::SpanishLight => Some(stem_spanish_light(&token)),
    }
}

/// Spanish function words that carry no search meaning ("lentes *de* sol").
/// Compared after lowercasing and accent folding. Kept deliberately short:
/// "sin" stays because "sin aro" is meaningful.
fn is_spanish_stopword(token: &str) -> bool {
    matches!(
        token,
        "de" | "del" | "la" | "las" | "el" | "los" | "lo" | "al" | "a" | "y" | "e" | "o" | "u"
            | "en" | "con" | "para" | "por" | "un" | "una" | "unos" | "unas" | "que" | "se"
            | "su" | "sus"
    )
}

/// Light Spanish stemmer. Expects a lowercased, diacritic-folded token.
///
/// Deliberately conservative: it only removes number and gender endings, never
/// derivational suffixes, and leaves short words and words with digits alone.
pub fn stem_spanish_light(token: &str) -> String {
    let len = token.chars().count();
    // Skip short words ("sol", "uv", "de") and codes with digits ("tr90", "uv400").
    if len < 4 || !token.chars().all(|c| c.is_ascii_lowercase()) {
        return token.to_string();
    }
    let mut w = token.to_string();

    // Plural: "luces" -> "luz", "lapices" -> "lapiz".
    if w.len() > 4 && w.ends_with("ces") {
        w.truncate(w.len() - 3);
        w.push('z');
        return w;
    }
    // Plural: drop a final "s" (but not "ss"): "monturas" -> "montura",
    // "colores" -> "colore" (the "e" goes in the next step).
    if w.ends_with('s') && !w.ends_with("ss") {
        w.pop();
    }
    // Gender / number vowel: "montura" -> "montur", "redondo" -> "redond",
    // "lente" -> "lent", "colore" -> "color". Keep at least 3 characters.
    if w.len() > 3 && (w.ends_with('a') || w.ends_with('o') || w.ends_with('e')) {
        w.pop();
    }
    w
}

/// Fold a single lowercased character, mapping common Latin diacritics to
/// their ASCII base form.
fn fold_into(c: char, buf: &mut String) {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => buf.push('a'),
        'ç' | 'ć' | 'č' => buf.push('c'),
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' => buf.push('e'),
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' => buf.push('i'),
        'ñ' | 'ń' => buf.push('n'),
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' => buf.push('o'),
        'ù' | 'ú' | 'û' | 'ü' | 'ū' => buf.push('u'),
        'ý' | 'ÿ' => buf.push('y'),
        'š' | 'ś' => buf.push('s'),
        'ž' | 'ź' | 'ż' => buf.push('z'),
        'đ' => buf.push('d'),
        'ł' => buf.push('l'),
        'ß' => buf.push_str("ss"),
        'æ' => buf.push_str("ae"),
        'œ' => buf.push_str("oe"),
        _ => buf.push(c),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn es(s: &str) -> Vec<String> {
        analyze_with(s, Stemmer::SpanishLight)
    }

    fn plain(s: &str) -> Vec<String> {
        analyze_with(s, Stemmer::None)
    }

    #[test]
    fn splits_lowercases_and_folds() {
        assert_eq!(plain("Hello, World! foo_bar 42"), vec!["hello", "world", "foo", "bar", "42"]);
        assert_eq!(plain("Fotocromático NIÑO Óptica"), vec!["fotocromatico", "nino", "optica"]);
        assert!(plain("--- !!! ").is_empty());
    }

    #[test]
    fn accents_do_not_matter() {
        assert_eq!(es("fotocromático"), es("fotocromatico"));
        assert_eq!(es("miopía graduación"), es("miopia graduacion"));
        assert_eq!(es("niños"), es("ninos"));
    }

    #[test]
    fn plural_matches_singular() {
        let pairs = [
            ("monturas", "montura"),
            ("redondas", "redonda"),
            ("lentes", "lente"),
            ("colores", "color"),
            ("cristales", "cristal"),
            ("graduaciones", "graduación"),
            ("flexibles", "flexible"),
            ("azules", "azul"),
            ("luces", "luz"),
            ("lápices", "lápiz"),
            ("anteojos", "anteojo"),
            ("dioptrías", "dioptría"),
        ];
        for (plural, singular) in pairs {
            assert_eq!(es(plural), es(singular), "{plural} vs {singular}");
        }
    }

    #[test]
    fn gender_matches() {
        assert_eq!(es("redondo"), es("redonda"));
        assert_eq!(es("negros"), es("negra"));
    }

    #[test]
    fn spanish_stopwords_dropped() {
        assert_eq!(es("lentes de sol"), vec!["lent", "sol"]);
        assert_eq!(es("Lente de contacto de color"), es("lente contacto color"));
        assert_eq!(es("montura sin aro"), vec!["montur", "sin", "aro"]);
        // Without the Spanish analyzer, nothing is dropped.
        assert_eq!(plain("lentes de sol"), vec!["lentes", "de", "sol"]);
    }

    #[test]
    fn short_words_and_codes_untouched() {
        assert_eq!(es("sol uv del tr90 uv400 1.74"), vec!["sol", "uv", "tr90", "uv400", "1", "74"]);
        assert_eq!(es("glass"), vec!["glass"]);
    }

    #[test]
    fn distinct_words_stay_distinct() {
        assert_ne!(es("montura"), es("monturas lente"));
        assert_ne!(es("titanio"), es("acetato"));
        assert_ne!(es("progresivo"), es("monofocal"));
    }
}
