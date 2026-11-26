/**
 * transferCodeExtractor.js
 *
 * Detects the "كود تحويل" command (with optional inline amount) and extracts an Egyptian
 * phone number and transfer amount from a quoted text message or adjacent split messages
 * from the same sender to generate a USSD transfer code:
 *   *9*7*<phoneNumber>*<amount>#
 */

const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const COMPACT_PHONE_RE = /(?<!\d)(?:(?:\+?20|0020)0?|0)(1[0125]\d{8})(?!\d)/;
const FORMATTED_PHONE_RE = /(?<!\d)(?:(?:\+?20|0020)[\s\-]*0?|0)(1[0125](?:[\s\-]*\d){8})(?!\d)/;
const AMOUNT_LABEL_RE = /^(?:المبلغ|مبلغ|القيمة|قيمة|amount)\s*:?\s*/i;
const CURRENCY_TOKEN_RE = /(?:ج\.م\.?|جنيه\s*مصري|جنيه|مصري|ج|EGP|LE)/gi;
const TRANSFER_CMD_RE = /^كود\s+(?:ال)?تحويل(?:\s+(\d[\d,]*(?:\.\d+)?)\s*(?:ج\.م\.?|جنيه\s*مصري|جنيه|مصري|ج|EGP|LE)?)?$/i;

const MAX_SPLIT_WINDOW_SEC = 300;
const MAX_SAME_SENDER_HOPS = 3;

function normalizeText(str) {
  return str
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/[٠-٩]/g, (d) => '0123456789'['٠١٢٣٤٥٦٧٨٩'.indexOf(d)])
    .replace(/[۰-۹]/g, (d) => '0123456789'['۰۱۲۳۴۵۶۷۸۹'.indexOf(d)])
    .replace(/٫/g, '.')
    .replace(/،/g, ',');
}

function matchEgyptianPhone(str) {
  const match = str.match(COMPACT_PHONE_RE) || str.match(FORMATTED_PHONE_RE);
  if (!match) return null;

  const digits = match[1].replace(/\D/g, '');
  if (digits.length !== 10) return null;

  return {
    phoneNumber: `0${digits}`,
    matchedText: match[0],
  };
}

function cleanAmountCandidate(str) {
  return str
    .replace(AMOUNT_LABEL_RE, '')
    .replace(/,/g, '')
    .replace(CURRENCY_TOKEN_RE, '')
    .trim();
}

function buildTransferResult(phoneNumber, amount) {
  return {
    valid: true,
    phoneNumber,
    amount,
    transferCode: `*9*7*${phoneNumber}*${amount}#`,
  };
}

/**
 * Parses the "كود تحويل" command and an optional inline amount (e.g. "كود تحويل 108").
 *
 * @param {string} rawText
 * @returns {{ isCommand: boolean, inlineAmount: string|null }}
 */
export function parseTransferCodeCommand(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { isCommand: false, inlineAmount: null };
  }

  const cleaned = normalizeText(rawText).trim().replace(/\s+/g, ' ');
  const match = cleaned.match(TRANSFER_CMD_RE);
  if (!match) {
    return { isCommand: false, inlineAmount: null };
  }

  let inlineAmount = null;
  if (match[1]) {
    const clean = match[1].replace(/,/g, '');
    const num = Number(clean);
    if (Number.isFinite(num) && num > 0) {
      inlineAmount = String(num);
    }
  }

  return { isCommand: true, inlineAmount };
}

/**
 * Checks whether the incoming text is the "كود تحويل" command.
 *
 * @param {string} rawText
 * @returns {boolean}
 */
export function isTransferCodeCommand(rawText) {
  return parseTransferCodeCommand(rawText).isCommand;
}

/**
 * Extracts Egyptian phone number and amount from a text message and builds `*9*7*<phone>*<amount>#`.
 *
 * @param {string} rawText
 * @returns {{ valid: boolean, phoneNumber: string|null, amount: string|null, transferCode: string|null }}
 */
export function extractTransferCodeData(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { valid: false, phoneNumber: null, amount: null, transferCode: null };
  }

  const text = normalizeText(rawText);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[=\-*#_]{3,}$/.test(line));

  let phoneNumber = null;
  let phoneLineIndex = -1;
  let matchedPhoneText = null;

  for (let i = 0; i < lines.length; i++) {
    const phoneMatch = matchEgyptianPhone(lines[i]);
    if (phoneMatch) {
      phoneNumber = phoneMatch.phoneNumber;
      phoneLineIndex = i;
      matchedPhoneText = phoneMatch.matchedText;
      break;
    }
  }

  let amount = null;

  // 1. Scan all other lines for the amount
  for (let i = 0; i < lines.length; i++) {
    if (i === phoneLineIndex) continue;

    const cleaned = cleanAmountCandidate(lines[i]);
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
      const num = Number(cleaned);
      if (Number.isFinite(num) && num > 0 && cleaned !== phoneNumber) {
        amount = String(num);
        break;
      }
    }
  }

  // 2. Fallback: amount on the same line as the phone number (e.g. "01152569932 2674")
  if (!amount && phoneLineIndex !== -1 && matchedPhoneText) {
    const remainder = lines[phoneLineIndex]
      .replace(matchedPhoneText, ' ')
      .replace(/,/g, '')
      .replace(CURRENCY_TOKEN_RE, '')
      .replace(/[-:/|]/g, ' ')
      .trim();

    const sameLineMatch = remainder.match(/(?<!\d)(\d+(?:\.\d+)?)(?!\d)/);
    if (sameLineMatch) {
      const cleaned = sameLineMatch[1];
      const num = Number(cleaned);
      if (Number.isFinite(num) && num > 0 && cleaned !== phoneNumber) {
        amount = String(num);
      }
    }
  }

  // 3. Fallback: scan anywhere in the normalized text with the matched phone removed
  if (!amount) {
    const textWithoutPhone = matchedPhoneText ? text.replace(matchedPhoneText, ' ') : text;
    const matches = textWithoutPhone.matchAll(/(?<!\d)(\d[\d,]*(?:\.\d+)?)(?!\d)/g);
    for (const match of matches) {
      const cleanVal = match[1].replace(/,/g, '');
      const num = Number(cleanVal);
      if (
        Number.isFinite(num) &&
        num > 0 &&
        cleanVal !== phoneNumber &&
        cleanVal.replace('.', '').length < 10
      ) {
        amount = String(num);
        break;
      }
    }
  }

  if (phoneNumber && amount) {
    return buildTransferResult(phoneNumber, amount);
  }

  return {
    valid: false,
    phoneNumber,
    amount,
    transferCode: null,
  };
}

/**
 * Resolves a transfer code from a quoted message, falling back to inline amount
 * or adjacent split messages from the same sender in `recentMessages`.
 *
 * @param {object} params
 * @param {string} params.quotedText
 * @param {string|null} [params.quotedId]
 * @param {string|null} [params.quotedSender]
 * @param {string|null} [params.inlineAmount]
 * @param {Array<{ id?: string|null, sender?: string|null, fromMe?: boolean, text: string, timestamp?: number }>} [params.recentMessages]
 * @returns {{ valid: boolean, phoneNumber: string|null, amount: string|null, transferCode: string|null }}
 */
export function resolveTransferCodeFromContext({
  quotedText,
  quotedId = null,
  quotedSender = null,
  inlineAmount = null,
  recentMessages = [],
}) {
  const quotedData = extractTransferCodeData(quotedText);

  if (inlineAmount && quotedData.phoneNumber) {
    return buildTransferResult(quotedData.phoneNumber, inlineAmount);
  }

  if (quotedData.valid) {
    return quotedData;
  }

  if ((!quotedData.phoneNumber && !quotedData.amount) || !Array.isArray(recentMessages) || recentMessages.length === 0) {
    return quotedData;
  }

  let quotedIndex = -1;
  if (quotedId) {
    for (let i = recentMessages.length - 1; i >= 0; i--) {
      if (recentMessages[i].id && recentMessages[i].id === quotedId) {
        quotedIndex = i;
        break;
      }
    }
  }

  if (quotedIndex === -1 && typeof quotedText === 'string') {
    const targetText = quotedText.trim();
    if (targetText) {
      for (let i = recentMessages.length - 1; i >= 0; i--) {
        const entry = recentMessages[i];
        if ((entry.text || '').trim() === targetText) {
          if (!quotedSender || entry.sender === quotedSender) {
            quotedIndex = i;
            break;
          }
          if (quotedIndex === -1) {
            quotedIndex = i;
          }
        }
      }
    }
  }

  if (quotedIndex === -1) {
    return quotedData;
  }

  const quotedEntry = recentMessages[quotedIndex];
  const isSameSender = (entry) =>
    entry.sender === quotedEntry.sender && Boolean(entry.fromMe) === Boolean(quotedEntry.fromMe);

  const searchDirection = (step, needField) => {
    let hops = 0;
    for (let i = quotedIndex + step; i >= 0 && i < recentMessages.length; i += step) {
      const candidate = recentMessages[i];
      if (!isSameSender(candidate)) continue;

      if (Math.abs((candidate.timestamp || 0) - (quotedEntry.timestamp || 0)) > MAX_SPLIT_WINDOW_SEC) {
        break;
      }

      hops += 1;
      if (hops > MAX_SAME_SENDER_HOPS) break;

      const candData = extractTransferCodeData(candidate.text);
      if (needField === 'amount') {
        if (candData.phoneNumber) break;
        if (candData.amount) return candData.amount;
      } else if (needField === 'phoneNumber') {
        if (candData.amount) break;
        if (candData.phoneNumber) return candData.phoneNumber;
      }
    }
    return null;
  };

  if (quotedData.phoneNumber && !quotedData.amount) {
    const foundAmount = searchDirection(1, 'amount') || searchDirection(-1, 'amount');
    if (foundAmount) {
      return buildTransferResult(quotedData.phoneNumber, foundAmount);
    }
  }

  if (quotedData.amount && !quotedData.phoneNumber) {
    const foundPhone = searchDirection(-1, 'phoneNumber') || searchDirection(1, 'phoneNumber');
    if (foundPhone) {
      return buildTransferResult(foundPhone, quotedData.amount);
    }
  }

  return quotedData;
}
