// backend/routes/ocr.js
const express = require('express');
const router = express.Router();
const Tesseract = require('tesseract.js');

const OCR_PROVIDER = process.env.OCR_PROVIDER || 'tesseract'; // 'tesseract' | 'ocrspace'
const OCR_SPACE_API_KEY = process.env.OCR_SPACE_API_KEY || null;
const sharp = require('sharp');

// ----------------------
// Configuration
// ----------------------
const MAX_IMAGE_BYTES = 6 * 1024 * 1024; // 6 MB
const RESIZE_WIDTH = 1400;
const AUTO_FARE_MIN = 1;   // adjust if you know minimum fare
const AUTO_FARE_MAX = 10000;
const CONFIDENCE_THRESHOLD = 40; // tokens under this confidence considered low

// ----------------------
// Helpers: sanitization & numeric parsing
// ----------------------

// ----------------------
// Helpers: sanitization & numeric parsing
// ----------------------
const sanitizeNumericString = (s) => {
  if (!s) return s;
  const map = {
    'O': '0', 'o': '0',
    'l': '1', 'I': '1', 'i': '1',
    'S': '5', 's': '5',
    'B': '8',
    'G': '6',
    '|': '1',
    '—': '-', '–': '-'
  };
  let out = '';
  for (const ch of s) out += (map[ch] !== undefined ? map[ch] : ch);
  out = out.replace(/[^0-9.,\-]/g, '');
  return out;
};

const parseNumericToken = (s) => {
  if (!s) return null;
  const cleaned = sanitizeNumericString(s);
  if (!cleaned) return null;
  const hasDot = cleaned.includes('.');
  const hasComma = cleaned.includes(',');
  let normalized = cleaned;

  if (hasDot && hasComma) {
    // assume comma thousands, remove
    normalized = cleaned.replace(/,/g, '');
  } else if (!hasDot && hasComma) {
    // if last group length 1-2 => decimal, else thousands
    const parts = cleaned.split(',');
    const last = parts[parts.length - 1];
    if (last.length === 1 || last.length === 2) {
      normalized = cleaned.replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  }
  normalized = normalized.replace(/^[^0-9\-]+|[^0-9\.]+$/g, '');
  const val = parseFloat(normalized);
  return isNaN(val) ? null : val;
};

// ----------------------
// Helper: extract price from plain text (for external OCR providers)
// ----------------------
const extractPriceFromPlainText = (text) => {
  if (!text) return { price: null, candidates: [] };
  const normalized = text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, '-');

  const autoKeywordRegex = /\b(auto|autorickshaw|auto-?rickshaw|rickshaw|auto fare|fare)\b/i;
  const currencyRegex = /(?:₹|Rs\.?|INR|USD|\$|€|EUR)\s*([0-9OolISBG|]+(?:[.,][0-9OolISBG|]{1,2})?)(?:\b|\/-|\s|$)/i;
  const numberRegex = /([0-9OolISBG|]+(?:[.,][0-9OolISBG|]{1,2})?)(?:\s*\/-)?/g;

  const lines = normalized.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const cand = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const c = currencyRegex.exec(line);
    if (c && c[1]) {
      const raw = c[1];
      const sanitized = sanitizeNumericString(raw).replace(',', '.');
      const val = parseFloat(sanitized);
      cand.push({
        lineIndex: i,
        line,
        raw,
        sanitized,
        value: isNaN(val) ? null : val,
        reason: 'currency_match'
      });
    }
    numberRegex.lastIndex = 0;
    let m;
    while ((m = numberRegex.exec(line)) !== null) {
      const raw = m[1];
      const sanitized = sanitizeNumericString(raw).replace(',', '.');
      const val = parseFloat(sanitized);
      cand.push({
        lineIndex: i,
        line,
        raw,
        sanitized,
        value: isNaN(val) ? null : val,
        reason: 'number_token'
      });
    }
  }

  const plausible = cand.filter(c => c.value !== null && c.value > 0 && c.value < 100000);
  if (plausible.length > 0) {
    // Prefer the largest plausible value (fares are typically the largest auto-related number)
    const best = plausible.reduce((a, b) => (a.value > b.value ? a : b));
    return { price: best.value, candidates: plausible };
  }
  return { price: null, candidates: cand };
};

// ----------------------
// Helper: compute center point of bbox (tesseract bbox fields can be x0,y0,x1,y1 or left,top,width,height)
// ----------------------
const bboxCenter = (b) => {
  if (!b) return { x: 0, y: 0 };
  if (b.x0 !== undefined && b.x1 !== undefined && b.y0 !== undefined && b.y1 !== undefined) {
    return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
  }
  // fallback for left/top/width/height
  if (b.x !== undefined && b.y !== undefined && b.w !== undefined && b.h !== undefined) {
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  }
  // try common names
  if (b.left !== undefined && b.top !== undefined && b.width !== undefined && b.height !== undefined) {
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }
  // some tesseract versions supply bbox as { x0,y0,x1,y1 } or { bbox: { x0, x1, y0, y1 } }
  if (b.bbox && b.bbox.x0 !== undefined) {
    const bb = b.bbox;
    return { x: (bb.x0 + bb.x1) / 2, y: (bb.y0 + bb.y1) / 2 };
  }
  return { x: 0, y: 0 };
};

// Euclidean distance
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// ----------------------
// Pick exact price from word-level data
// ----------------------
const pickExactPriceFromWords = (tessData, options = {}) => {
  options = Object.assign({
    autoKeywordRegex: /\b(auto|autorickshaw|auto-?rickshaw|rickshaw|fare|auto fare)\b/i,
    currencyRegex: /₹|Rs\.?|INR|\$|USD|€|EUR/,
    minVal: AUTO_FARE_MIN,
    maxVal: AUTO_FARE_MAX
  }, options);

  const rawWords = (tessData && tessData.words) ? tessData.words : [];
  // Map words to normalized structure
  const words = rawWords.map(w => {
    // Tesseract returns different shapes depending on versions; try to normalize
    const bbox = (w.bbox) ? w.bbox : (w.bbox || (w.x0 !== undefined ? { x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 } : (w.bbox || { x0: w.left || w.x || 0, x1: (w.left || w.x || 0) + (w.width || w.w || 0), y0: w.top || w.y || 0, y1: (w.top || w.y || 0) + (w.height || w.h || 0) })));
    const center = bboxCenter(bbox);
    return {
      text: (w.text || '').trim(),
      conf: (typeof w.confidence === 'number') ? w.confidence : (typeof w.conf === 'number' ? w.conf : (w.confidence || 0)),
      bbox,
      center,
      raw: w
    };
  });

  // Collect numeric candidates
  const splitToken = (text) => {
    if (!text) return [];
    const parts = text.split(/[\\/]/g).map(p => p.trim()).filter(Boolean);
    return parts.length > 0 ? parts : [text];
  };

  const numericCandidates = [];
  for (const w of words) {
    if (!w.text) continue;
    const segments = splitToken(w.text);
    for (const seg of segments) {
      const sanitized = sanitizeNumericString(seg);
      if (!sanitized) continue;
      const parsed = parseNumericToken(sanitized);
      if (parsed === null) continue;
      if (parsed < options.minVal || parsed > options.maxVal) continue;
      numericCandidates.push({ ...w, text: seg, parsed, sanitized, originalText: w.text });
    }
  }

  // find anchors
  const currencyWords = words.filter(w => options.currencyRegex.test(w.text));
  const keywordWords = words.filter(w => options.autoKeywordRegex.test(w.text));

  // Score candidates by confidence and proximity to anchors (currency or keyword)
  const scored = numericCandidates.map(nc => {
    let bestProx = Infinity;
    let anchorType = null;
    for (const c of currencyWords) {
      const d = distance(nc.center, c.center);
      if (d < bestProx) { bestProx = d; anchorType = 'currency'; }
    }
    for (const k of keywordWords) {
      const d = distance(nc.center, k.center);
      if (d < bestProx) { bestProx = d; anchorType = 'keyword'; }
    }
    const digitCount = (nc.sanitized || '').replace(/[^0-9]/g, '').length;
    const lengthPenalty = Math.max(0, digitCount - 3) * 6;
    // Score formula: confidence weighted higher, proximity penalizes. Adjust weights as needed.
    const score = (nc.conf || 0) * 2 - (isFinite(bestProx) ? bestProx * 0.08 : 0) - lengthPenalty;
    return { ...nc, score, bestProx, anchorType };
  });

  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    return {
      success: true,
      exact_text: top.text,
      parsed_value: top.parsed,
      confidence: top.conf,
      bbox: top.bbox,
      reason: 'word_confidence_proximity',
      allCandidates: scored
    };
  }

  // fallback: no word-level numeric candidate found
  return { success: false, reason: 'no_word_candidates', allCandidates: numericCandidates };
};

// ----------------------
// Recognize with params (pass params directly to Tesseract.recognize)
// ----------------------
const recognizeWithParams = async (buf, params = {}) => {
  const options = Object.assign(
    {
      logger: m => console.log('[Tesseract]', m),
      tessedit_char_whitelist: '0123456789.,/-₹Rs$€EURINR',
      tessedit_pageseg_mode: '6',
    },
    params || {}
  );
  const { data } = await Tesseract.recognize(buf, 'eng', options);
  return data;
};

// ----------------------
// External OCR provider: OCR.Space
// ----------------------
const ocrWithOcrSpace = async (rawBase64) => {
  if (!OCR_SPACE_API_KEY) {
    throw new Error('OCR_SPACE_API_KEY not configured');
  }
  const body = new URLSearchParams();
  // OCR.Space expects full data URL or plain base64, both are accepted
  body.append('apikey', OCR_SPACE_API_KEY);
  body.append('language', 'eng');
  body.append('isOverlayRequired', 'false');
  body.append('base64Image', `data:image/jpeg;base64,${rawBase64}`);

  const resp = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body
  });

  if (!resp.ok) {
    throw new Error(`OCR.Space HTTP ${resp.status}`);
  }

  const json = await resp.json();
  if (!json || !Array.isArray(json.ParsedResults) || json.ParsedResults.length === 0) {
    throw new Error('OCR.Space returned no results');
  }

  const fullText = json.ParsedResults.map(r => r.ParsedText || '').join('\n');
  const { price, candidates } = extractPriceFromPlainText(fullText);

  if (price !== null && price !== undefined) {
    const numericPrice = Number(price);
    return {
      success: true,
      price: numericPrice,
      price_formatted: numericPrice.toFixed(2),
      exact_text: String(price),
      confidence: null,
      bbox: null,
      reason: 'ocrspace_text_extraction',
      text: fullText,
      candidates
    };
  }

  return {
    success: false,
    message: 'No price detected (OCR.Space)',
    text: fullText,
    candidates
  };
};

// ----------------------
// Rerun OCR on a cropped bbox to confirm token (higher resolution)
// bbox expected to have x0,x1,y0,y1 or left/top/width/height
// ----------------------
const cropBufferFromBBox = async (originalBuffer, bbox) => {
  // Try to find box values robustly. If structure different, try to map accordingly.
  let left, top, width, height;
  if (bbox.x0 !== undefined && bbox.x1 !== undefined && bbox.y0 !== undefined && bbox.y1 !== undefined) {
    left = Math.max(0, Math.floor(bbox.x0));
    top = Math.max(0, Math.floor(bbox.y0));
    width = Math.max(1, Math.ceil(bbox.x1 - bbox.x0));
    height = Math.max(1, Math.ceil(bbox.y1 - bbox.y0));
  } else if (bbox.left !== undefined && bbox.top !== undefined) {
    left = Math.max(0, Math.floor(bbox.left));
    top = Math.max(0, Math.floor(bbox.top));
    width = Math.max(1, Math.ceil(bbox.width || bbox.w || 50));
    height = Math.max(1, Math.ceil(bbox.height || bbox.h || 20));
  } else if (bbox.x !== undefined && bbox.y !== undefined) {
    left = Math.max(0, Math.floor(bbox.x));
    top = Math.max(0, Math.floor(bbox.y));
    width = Math.max(1, Math.ceil(bbox.w || bbox.width || 50));
    height = Math.max(1, Math.ceil(bbox.h || bbox.height || 20));
  } else {
    // can't crop reliably
    return null;
  }

  try {
    // crop and upscale for better OCR
    const cropped = await sharp(originalBuffer)
      .extract({ left, top, width, height })
      .resize({ width: Math.min(2000, width * 4), withoutEnlargement: false }) // enlarge to help char clarity
      .grayscale()
      .normalize()
      .png()
      .toBuffer();
    return cropped;
  } catch (e) {
    console.warn('Cropping failed:', e.message || e);
    return null;
  }
};

// ----------------------
// Route: POST /api/ocr/extract-price
// Body: { imageBase64: "data:image/jpeg;base64,..." }
// ----------------------
router.post('/extract-price', async (req, res) => {
  try {
    const { imageBase64 } = req.body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ success: false, message: 'No image provided' });
    }

    // extract raw base64 payload
    const dataPrefixMatch = imageBase64.match(/^data:(image\/[a-zA-Z+]+);base64,(.*)$/);
    let rawBase64;
    if (dataPrefixMatch) rawBase64 = dataPrefixMatch[2];
    else rawBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '').trim();

    const approxBytes = Math.ceil((rawBase64.length * 3) / 4);
    if (approxBytes > MAX_IMAGE_BYTES) {
      return res.status(413).json({ success: false, message: `Image too large (${Math.round(approxBytes/1024)} KB). Max ${(MAX_IMAGE_BYTES/1024)} KB.` });
    }

    // If external OCR provider is configured, use it and return early
    if (OCR_PROVIDER === 'ocrspace' && OCR_SPACE_API_KEY) {
      try {
        const ocrResult = await ocrWithOcrSpace(rawBase64);
        const statusCode = ocrResult.success ? 200 : 200;
        return res.status(statusCode).json(ocrResult);
      } catch (e) {
        console.error('OCR.Space error:', e);
        // fall through to local Tesseract as fallback
      }
    }

    const imgBuffer = Buffer.from(rawBase64, 'base64');

    // Preprocess: grayscale, normalize, slight contrast boost, resize
    let preprocessedBuffer;
    try {
      preprocessedBuffer = await sharp(imgBuffer)
        .grayscale()
        .resize({ width: RESIZE_WIDTH, withoutEnlargement: true })
        .normalize()
        .linear(1.2, 0)
        .png()
        .toBuffer();
    } catch (shErr) {
      console.warn('Sharp preprocessing failed, using original buffer:', shErr.message || shErr);
      preprocessedBuffer = imgBuffer;
    }

    // Run two passes: psm=6 (single block) and psm=11 (sparse text)
    const data1 = await recognizeWithParams(preprocessedBuffer, { tessedit_pageseg_mode: '6' });
    const data2 = await recognizeWithParams(preprocessedBuffer, { tessedit_pageseg_mode: '11' });

    const combinedText = (data1.text || '') + '\n' + (data2.text || '');

    // Strong currency-pattern extraction first: e.g. "₹219.92" or "Rs 219.92"
    const strongCurrencyExtract = (() => {
      if (!combinedText) return null;
      const norm = combinedText.replace(/[\u2018\u2019]/g, "'").replace(/[\u2013\u2014]/g, '-');
      const currencyPattern = /(?:₹|Rs\.?|INR)\s*([0-9OolISBG|]+(?:[.,][0-9OolISBG|]{1,2})?)/gi;
      let best = null;
      let m;
      while ((m = currencyPattern.exec(norm)) !== null) {
        const raw = m[1];
        const sanitized = sanitizeNumericString(raw);
        const parsed = parseNumericToken(sanitized);
        if (parsed === null) continue;
        if (parsed < AUTO_FARE_MIN || parsed > AUTO_FARE_MAX) continue;
        if (!best || parsed > best.parsed) {
          best = { raw, sanitized, parsed };
        }
      }
      // Uber-style "Auto 219.92" pattern (without explicit currency symbol)
      const autoPattern = /\bAuto\s+([0-9OolISBG|]+(?:[.,][0-9OolISBG|]{1,2})?)/gi;
      let autoMatch;
      while ((autoMatch = autoPattern.exec(norm)) !== null) {
        const raw = autoMatch[1];
        const sanitized = sanitizeNumericString(raw);
        const parsed = parseNumericToken(sanitized);
        if (parsed === null) continue;
        if (parsed < AUTO_FARE_MIN || parsed > AUTO_FARE_MAX) continue;
        if (!best || parsed >= best.parsed) {
          best = { raw, sanitized, parsed };
        }
      }
      return best;
    })();

    if (strongCurrencyExtract) {
      const numericPrice = Number(strongCurrencyExtract.parsed);
      return res.json({
        success: true,
        price: numericPrice,
        price_formatted: Number(numericPrice).toFixed(2),
        exact_text: strongCurrencyExtract.raw,
        confidence: null,
        bbox: null,
        reason: 'strong_currency_regex',
        pass: null,
        text: combinedText,
        candidates: []
      });
    }

    const pick1 = pickExactPriceFromWords(data1);
    const pick2 = pickExactPriceFromWords(data2);

    // Merge candidates: prefer picks with success and higher confidence
    const candidates = [];
    if (pick1 && pick1.success) candidates.push({ ...pick1, pass: 6 });
    if (pick2 && pick2.success) candidates.push({ ...pick2, pass: 11 });

    // If no direct word-level pick, fallback to text-based extraction (line heuristics)
    let fallbackResult = null;
    if (candidates.length === 0) {
      // Attempt fallback heuristic on concatenated text
      // very small inline version of extractPriceFromText behavior:
      const extractPriceFromText = (text) => {
        if (!text) return { price: null, candidates: [] };
        const normalized = text.replace(/[\u2018\u2019]/g, "'").replace(/[\u2013\u2014]/g, '-');
        const autoKeywordRegex = /\b(auto|autorickshaw|auto-?rickshaw|rickshaw|auto fare|fare)\b/i;
        const currencyRegex = /(?:₹|Rs\.?|INR|USD|\$|€|EUR)\s*([0-9]+(?:[.,][0-9]{1,2})?)(?:\b|\/-|\s|$)/i;
        const numberRegex = /([0-9OolISBG|]+(?:[.,][0-9OolISBG|]{1,2})?)(?:\s*\/-)?/g;
        const lines = normalized.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const cand = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const c = currencyRegex.exec(line);
          if (c && c[1]) {
            const raw = c[1];
            const sanitized = sanitizeNumericString(raw).replace(',', '.');
            const val = parseFloat(sanitized);
            cand.push({ lineIndex: i, line, raw, sanitized, value: isNaN(val) ? null : val, reason: 'currency_match' });
          }
          numberRegex.lastIndex = 0;
          let m;
          while ((m = numberRegex.exec(line)) !== null) {
            const raw = m[1];
            const sanitized = sanitizeNumericString(raw).replace(',', '.');
            const val = parseFloat(sanitized);
            cand.push({ lineIndex: i, line, raw, sanitized, value: isNaN(val) ? null : val, reason: 'number_token' });
          }
        }
        const plausible = cand.filter(c => c.value !== null && c.value > 0 && c.value < 100000);
        if (plausible.length > 0) {
          // return max as a quick fallback
          const best = plausible.reduce((a, b) => (a.value > b.value ? a : b));
          return { price: best.value, candidates: plausible };
        }
        return { price: null, candidates: cand };
      };
      fallbackResult = extractPriceFromText(combinedText);
    }

    // Decide final result
    let final = null;
    if (candidates.length > 0) {
      // pick the candidate with highest confidence (and as tiebreaker higher score if available)
      candidates.sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || (b.score || 0) - (a.score || 0));
      final = candidates[0];
      // If low confidence, try to crop bbox and re-run high-res OCR for confirmation
      if ((final.confidence || 0) < CONFIDENCE_THRESHOLD && final.bbox) {
        const cropped = await cropBufferFromBBox(preprocessedBuffer, final.bbox);
        if (cropped) {
          try {
            // run a focused recognize with a very tight whitelist to parse exact characters
            const { data: cropData } = await recognizeWithParams(cropped, {
              tessedit_char_whitelist: '0123456789.,-₹Rs',
              tessedit_pageseg_mode: '7', // treat as a single text line
            });
            // examine cropData.words and try to parse a leading numeric token
            const cropWords = (cropData && cropData.words) ? cropData.words : [];
            let bestCrop = null;
            for (const w of cropWords) {
              const txt = (w.text || '').trim();
              const parsed = parseNumericToken(txt);
              if (parsed !== null) {
                if (!bestCrop || (w.confidence || 0) > (bestCrop.confidence || 0)) {
                  bestCrop = { text: txt, parsed, confidence: w.confidence || w.conf };
                }
              }
            }
            if (bestCrop) {
              final.parsed_value = bestCrop.parsed;
              final.exact_text = bestCrop.text;
              final.confidence = bestCrop.confidence;
              final.reason = 'cropped_confirm';
            }
          } catch (e) {
            console.warn('Crop OCR failed:', e.message || e);
          }
        }
      }
    } else if (fallbackResult && fallbackResult.price) {
      final = {
        success: true,
        exact_text: String(fallbackResult.price),
        parsed_value: fallbackResult.price,
        confidence: null,
        bbox: null,
        reason: 'text_fallback',
        allCandidates: fallbackResult.candidates
      };
    }

    // Last-resort numeric fallback: if still no final pick but we saw any plausible numbers,
    // choose the "best" looking fare so that we always return something when digits are present.
    if (!final) {
      const allFallback = [];
      if (fallbackResult && Array.isArray(fallbackResult.candidates)) {
        for (const c of fallbackResult.candidates) {
          if (typeof c.value === 'number' && c.value > 0 && c.value < 100000) {
            allFallback.push({ value: c.value, source: 'text_candidate' });
          }
        }
      }
      // As an extra safety, also consider any parsed numeric tokens from text alone
      const combinedText = (data1.text || '') + '\n' + (data2.text || '');
      if (combinedText) {
        const simpleNumRegex = /([0-9]{2,5})/g;
        let m;
        while ((m = simpleNumRegex.exec(combinedText)) !== null) {
          const v = parseInt(m[1], 10);
          if (!isNaN(v) && v > 0 && v < 100000) {
            allFallback.push({ value: v, source: 'simple_text_scan' });
          }
        }
      }
      if (allFallback.length > 0) {
        // Prefer 2–3 digit values that look like typical fares
        allFallback.sort((a, b) => {
          const digitsA = String(a.value).length;
          const digitsB = String(b.value).length;
          const favA = (digitsA === 2 || digitsA === 3) ? 0 : Math.abs(digitsA - 3);
          const favB = (digitsB === 2 || digitsB === 3) ? 0 : Math.abs(digitsB - 3);
          return favA - favB || a.value - b.value;
        });
        const best = allFallback[0];
        final = {
          success: true,
          exact_text: String(best.value),
          parsed_value: best.value,
          confidence: null,
          bbox: null,
          reason: 'numeric_last_resort',
          allCandidates: allFallback
        };
      }
    }

    // Build response
    // Build response
if (final && final.parsed_value !== undefined && final.parsed_value !== null) {
  const numericPrice = Number(final.parsed_value);

  const payload = {
    success: true,
    price: numericPrice,
    price_formatted: Number(numericPrice).toFixed(2),
    exact_text: final.exact_text || null,
    confidence: final.confidence || null,
    bbox: final.bbox || null,
    reason: final.reason || null,
    pass: final.pass || null,
    text: (data1.text || '') + '\n' + (data2.text || ''),
    candidates: (final.allCandidates || []),
  };

  console.log('OCR RESPONSE PAYLOAD:', JSON.stringify(payload, null, 2));

  return res.json(payload);
}  else {
  // failed to detect
  const payload = {
    success: false,
    message: 'No price detected',
    text: (data1.text || '') + '\n' + (data2.text || ''),
    candidates: fallbackResult ? fallbackResult.candidates : []
  };

  console.log('OCR RESPONSE PAYLOAD:', JSON.stringify(payload, null, 2));

  return res.json(payload);
}
  } catch (err) {
    console.error('OCR route error:', err);
    return res.status(500).json({ success: false, message: err.message || 'OCR processing failed' });
  }
});

module.exports = router;
