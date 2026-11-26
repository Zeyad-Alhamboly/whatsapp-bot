import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  extractMessageContent,
  jidNormalizedUser,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import path from 'path';
import dotenv from 'dotenv';
import { logger } from './lib/logger.js';
import { extractReceiptData } from './lib/receiptExtractor.js';
import { extractOrderData } from './lib/orderExtractor.js';
import { extractUsdtData, parseRateFromCaption } from './lib/usdtExtractor.js';
import { extractIncomeTextData } from './lib/incomeExtractor.js';
import { parseTransferCodeCommand, resolveTransferCodeFromContext } from './lib/transferCodeExtractor.js';
import { config } from './lib/configService.js';
import * as db from './lib/supabaseService.js';

import fs from 'fs';

// Load environment variables (.env.development if it exists, fallback to .env)
const devEnvPath = path.join(process.cwd(), '.env.development');
if (fs.existsSync(devEnvPath)) {
  dotenv.config({ path: devEnvPath });
} else {
  dotenv.config();
}

const AUTH_PATH = path.join(process.cwd(), 'auth_info');

// Helper to send WhatsApp text notification (alert)
async function sendAlert(sock, message, targetJid = null) {
  try {
    const alertNumber = await config.get('alert_phone_number', 'ALERT_PHONE_NUMBER', '');
    const alertPrefix = config.getSync('msg_alert_prefix', null, '🚨 *Hefny Accounting Alert:*');
    const recipient = targetJid || (alertNumber ? `${alertNumber}@s.whatsapp.net` : null);
    if (!recipient) {
      logger.warn('alert_phone_number is not configured (DB or .env)');
      return;
    }
    await sock.sendMessage(recipient, { text: `${alertPrefix} \n\n${message}` });
    logger.success(`Alert notification sent to: ${recipient}`);
  } catch (err) {
    logger.error('Failed to send alert notification:', err);
  }
}

const groupNameCache = new Map();

// Helper to fetch group name and cache it
async function getGroupName(sock, jid) {
  if (groupNameCache.has(jid)) {
    return groupNameCache.get(jid);
  }
  try {
    const metadata = await sock.groupMetadata(jid);
    if (metadata && metadata.subject) {
      groupNameCache.set(jid, metadata.subject);
      return metadata.subject;
    }
  } catch (err) {
    // Fail silently
  }
  return 'مجموعة غير معروفة';
}

// Helper to extract image message from message object
function getImageMessage(message) {
  if (!message) return null;
  const type = getContentType(message);
  if (type === 'imageMessage') {
    return message.imageMessage;
  }
  if (type === 'viewOnceMessage' || type === 'viewOnceMessageV2') {
    const content = message[type]?.message;
    if (getContentType(content) === 'imageMessage') {
      return content.imageMessage;
    }
  }
  if (type === 'documentMessage') {
    const doc = message.documentMessage;
    if (doc.mimetype?.startsWith('image/')) {
      return doc;
    }
  }
  return null;
}

const recentGroupMessages = new Map();
const MAX_RECENT_MESSAGES_PER_GROUP = 100;

function toUnixSeconds(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts && typeof ts.toNumber === 'function') return ts.toNumber();
  const numeric = Number(ts);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  return Math.floor(Date.now() / 1000);
}

function recordGroupTextMessage(groupJid, entry) {
  const trimmed = (entry?.text || '').trim();
  if (!trimmed) return;
  if (parseTransferCodeCommand(trimmed).isCommand) return;
  if (/^\*9\*7\*\d+\*\d+(?:\.\d+)?#$/.test(trimmed)) return;
  if (/^[⚠️✅❌🚨]/.test(trimmed)) return;

  let list = recentGroupMessages.get(groupJid);
  if (!list) {
    list = [];
    recentGroupMessages.set(groupJid, list);
  }

  if (entry.id && list.some((item) => item.id === entry.id)) {
    return;
  }

  list.push({ ...entry, text: trimmed });
  if (list.length > MAX_RECENT_MESSAGES_PER_GROUP) {
    list.splice(0, list.length - MAX_RECENT_MESSAGES_PER_GROUP);
  }
}

// Helper to extract plain text from a message (unwrapping ephemeral/viewOnce wrappers)
function getMessageText(message) {
  if (!message) return '';
  const unwrapped = extractMessageContent(message) || message;
  return unwrapped?.conversation || unwrapped?.extendedTextMessage?.text || '';
}

// Helper to extract text/caption and metadata from a quoted (replied-to) message
function getQuotedMessageInfo(message) {
  if (!message) {
    return { hasQuoted: false, quotedText: '', quotedId: null, quotedSender: null };
  }
  const unwrapped = extractMessageContent(message) || message;
  const contextInfo =
    unwrapped?.extendedTextMessage?.contextInfo ||
    unwrapped?.imageMessage?.contextInfo ||
    unwrapped?.videoMessage?.contextInfo ||
    unwrapped?.documentMessage?.contextInfo ||
    null;

  if (!contextInfo?.quotedMessage) {
    return { hasQuoted: false, quotedText: '', quotedId: null, quotedSender: null };
  }

  const quoted = extractMessageContent(contextInfo.quotedMessage) || contextInfo.quotedMessage;
  const quotedText =
    quoted?.conversation ||
    quoted?.extendedTextMessage?.text ||
    quoted?.imageMessage?.caption ||
    quoted?.videoMessage?.caption ||
    quoted?.documentMessage?.caption ||
    '';

  return {
    hasQuoted: true,
    quotedText,
    quotedId: contextInfo.stanzaId || null,
    quotedSender: contextInfo.participant ? jidNormalizedUser(contextInfo.participant) : null,
  };
}

// Connection function
async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_PATH);

  const waLogger = pino({ level: 'warn' });

  // Fetch the latest active WhatsApp Web protocol version
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info(`Using WhatsApp Web v${version.join('.')}, isLatest: ${isLatest}`);

  const sock = (makeWASocket.default || makeWASocket)({
    version,
    auth: state,
    logger: waLogger,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 20_000,
    keepAliveIntervalMs: 30_000,
    defaultQueryTimeoutMs: undefined,
    retryRequestDelayMs: 250,
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      logger.info('Scan the QR code below to connect WhatsApp:');
      qrcode.generate(qr, { small: true });
      await db.updateBotStatus('DISCONNECTED', qr);
    }

    if (connection === 'close') {
      if (sock.cmdInterval) clearInterval(sock.cmdInterval);

      const code = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output?.statusCode
        : undefined;
      const shouldReconnect = code !== DisconnectReason.loggedOut;

      logger.error(`Connection closed. Code: ${code ?? 'n/a'} — ${lastDisconnect?.error?.message || 'unknown'}`);
      
      if (lastDisconnect) {
        console.dir(lastDisconnect, { depth: null });
        if (lastDisconnect.error?.output) {
          logger.error(`Error Output: ${JSON.stringify(lastDisconnect.error.output, null, 2)}`);
        }
        if (lastDisconnect.error?.stack) {
          logger.error(`Error Stack: ${lastDisconnect.error.stack}`);
        }
      }

      if (shouldReconnect) {
        logger.info('Reconnecting in 3 seconds...');
        await db.updateBotStatus('CONNECTING');
        setTimeout(() => connectToWhatsApp(), 3000);
      } else {
        logger.alert('Logged out from WhatsApp. Please delete the auth_info directory and run again to scan a new QR code.');
        await db.updateBotStatus('DISCONNECTED');
      }
    } else if (connection === 'open') {
      logger.success('Successfully connected to WhatsApp!');
      await db.updateBotStatus('CONNECTED');

      const user = sock.user;
      logger.info(`Bot WhatsApp Number: ${user.id.split(':')[0]}`);

      // Periodically check for commands from dashboard
      const cmdInterval = setInterval(async () => {
        try {
          await config.refresh();
          const command = config.getSync('bot_command', null, '');
          if (command === 'LOGOUT') {
            logger.warn('Logout command received from Admin Panel. Logging out...');
            clearInterval(cmdInterval);
            await db.clearBotCommand();
            await db.updateBotStatus('DISCONNECTED');
            await sock.logout();
          }
        } catch (err) {
          logger.warn(`Failed to process bot commands: ${err.message}`);
        }
      }, 7000);

      sock.cmdInterval = cmdInterval;

      // Read target groups from DB (fresh on each connection)
      const targetGroups = await config.getList('target_group_ids', 'TARGET_GROUP_ID');
      if (targetGroups.length === 0) {
        logger.warn('target_group_ids is not configured (DB or .env).');
        logger.info('Please send a message to the target group and copy the Group ID logged in this console.');
      } else {
        logger.info(`Monitoring Groups: ${targetGroups.join(', ')}`);
      }
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Monitor incoming messages
  sock.ev.on('messages.upsert', async (m) => {
    logger.info(`[messages.upsert] Triggered with type: ${m.type}, messages count: ${m.messages.length}`);
    if (m.type !== 'notify') return;

    for (const msg of m.messages) {
      try {
        // Read dynamic config on each message (served from cache)
        const apiKey   = await config.get('gemini_api_key', 'GEMINI_API_KEY', '');
        const targetGroups = await config.getList('target_group_ids', 'TARGET_GROUP_ID');
        const incomeGroups = await config.getList('income_group_ids', 'INCOME_GROUP_ID');

        const from       = msg.key.remoteJid;
        const isGroup    = from.endsWith('@g.us');
        const senderJid  = msg.key.participant || msg.key.remoteJid;
        const contentType = msg.message ? getContentType(msg.message) : 'no-message-content';

        logger.info(`[RECV] jid=${from} | isGroup=${isGroup} | sender=${senderJid.split('@')[0]} | type=${contentType || 'unknown'} | fromMe=${msg.key.fromMe}`);

        // Get group name and log it to terminal (so it goes to database bot_logs)
        if (isGroup) {
          const groupName = await getGroupName(sock, from);
          logger.info(`تلقيت رسالة في جروب "${groupName}" | معرف الجروب (Group ID) هو: ${from}`);
          await db.upsertDiscoveredGroup(from, groupName);
        }

        // Record recent group text messages before fromMe skip so split messages from any sender are captured.
        const incomingText = getMessageText(msg.message);
        const transferCmd = parseTransferCodeCommand(incomingText);
        const isTransferCmd = transferCmd.isCommand;
        const normalizedSender = jidNormalizedUser(senderJid);

        if (isGroup && incomingText && !isTransferCmd) {
          recordGroupTextMessage(from, {
            id: msg.key.id || null,
            sender: normalizedSender,
            fromMe: !!msg.key.fromMe,
            text: incomingText,
            timestamp: toUnixSeconds(msg.messageTimestamp),
          });
        }

        // Skip our own TEXT messages to avoid loops (bot auto-replies are always text).
        // Images with fromMe=true and the "كود تحويل" command from the owner must still be processed.
        const isImageMessage = !!(msg.message?.imageMessage || msg.message?.ephemeralMessage?.message?.imageMessage || msg.message?.viewOnceMessage?.message?.imageMessage || msg.message?.viewOnceMessageV2?.message?.imageMessage);
        if (msg.key.fromMe && !isImageMessage && !isTransferCmd) {
          continue;
        }

        // Discovery mode (no groups configured)
        if (isGroup && targetGroups.length === 0) {
          logger.info(`[DISCOVERY] Received group message in "${msg.pushName || 'Unknown'}" | Group JID ID: ${from}`);
          logger.info('Copy this ID to target_group_ids in the Admin Settings page.');
        }

        const isIncomeGroup = incomeGroups.includes(from);

        // Skip if not from target groups or income groups
        if (targetGroups.length > 0 && !targetGroups.includes(from) && !incomeGroups.includes(from)) {
          logger.info(`[SKIP] Message from other group (${from}), not in monitored groups. Ignoring.`);
          continue;
        }

        // ── Transfer Code Command ("كود تحويل") ─────────────────
        if (isTransferCmd) {
          const { hasQuoted, quotedText, quotedId, quotedSender } = getQuotedMessageInfo(msg.message);
          if (!hasQuoted) {
            logger.info(`[TRANSFER CODE] Command received without a quoted message in (${from}).`);
            await sock.sendMessage(
              from,
              { text: '⚠️ يرجى الرد على الرسالة التي تحتوي على رقم الهاتف والمبلغ بكلمة "كود تحويل".' },
              { quoted: msg }
            );
            continue;
          }

          const transferData = resolveTransferCodeFromContext({
            quotedText,
            quotedId,
            quotedSender,
            inlineAmount: transferCmd.inlineAmount,
            recentMessages: recentGroupMessages.get(from) || [],
          });
          if (transferData.valid) {
            logger.success(`[TRANSFER CODE] Generated ${transferData.transferCode} (Phone=${transferData.phoneNumber}, Amount=${transferData.amount})`);
            await sock.sendMessage(from, { text: transferData.transferCode }, { quoted: msg });
          } else {
            logger.warn(`[TRANSFER CODE] Could not extract phone/amount from quoted text: "${quotedText}"`);
            await sock.sendMessage(
              from,
              { text: '⚠️ تعذر استخراج رقم الهاتف أو المبلغ من الرسالة المردود عليها.' },
              { quoted: msg }
            );
          }
          continue;
        }

        // Validate API key for standard non-income image/text processing
        if (!apiKey && !isIncomeGroup) {
          logger.error('[SKIP] gemini_api_key is not configured in DB or .env. Cannot process messages.');
          continue;
        }

        // ── Image messages ───────────────────────────────────────
        const imageMsg = getImageMessage(msg.message);
        if (!imageMsg) {
          // Text message
          const text = incomingText;

          // ── Handle Income Group Text Messages ────────────────────
          if (isIncomeGroup) {
            logger.info(`[INCOME GROUP] Processing text income transaction in group (${from})...`);
            const incomeData = extractIncomeTextData(text);

            if (incomeData.isIncome && incomeData.phoneNumber && incomeData.amount) {
              logger.info(`Extracted income transaction: Phone=${incomeData.phoneNumber} | Amount=${incomeData.amount} | Name=${incomeData.customerName || 'N/A'}`);

              const account = await db.findAccountByWalletNumber(incomeData.phoneNumber);

              if (!account) {
                logger.alert(`Income wallet number ${incomeData.phoneNumber} does not match any registered account!`);
                const failedReceipt = {
                  amount: incomeData.amount,
                  walletNumber: incomeData.phoneNumber,
                  recipientNumber: incomeData.phoneNumber,
                  recipientName: incomeData.customerName || null,
                  provider: 'WhatsApp Text',
                };
                await db.logFailedAttempt(failedReceipt, 'no_account', senderJid, `Wallet number ${incomeData.phoneNumber} not registered.`);

                const noAccMsg = config.format(
                  config.getSync('msg_no_account', null, '❌ *خطأ في تسجيل المعاملة:*\nرقم المحفظة ({wallet_number}) غير مسجل في النظام البنكي.\nالمبلغ: {amount} ج.م\nالرجاء إضافة الحساب أولاً أو مراجعة الرقم.'),
                  { wallet_number: incomeData.phoneNumber, amount: incomeData.amount }
                );
                await sock.sendMessage(from, { text: noAccMsg, quoted: msg });
                await sendAlert(sock, `Income wallet number (${incomeData.phoneNumber}) unmatched! Amount: ${incomeData.amount} EGP`);
                continue;
              }

              logger.success(`Account matched for income: ${account.owner_name} (Current Balance: ${account.current_balance} EGP)`);

              const receiptData = {
                amount: incomeData.amount,
                walletNumber: incomeData.phoneNumber,
                recipientNumber: incomeData.phoneNumber,
                recipientName: incomeData.customerName || account.owner_name,
                provider: 'WhatsApp Text',
                referenceId: `TXT-INC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                date: new Date().toISOString().substring(0, 10),
              };

              // Record transaction (type = 'income' automatically increases account current_balance in DB)
              await db.recordTransaction(receiptData, account.id, senderJid, 'income');

              const successTemplate = config.getSync(
                'msg_income_text_success_template',
                null,
                '✅ *تم تسجيل معاملة إيداع (داخل) بنجاح!*\n━━━━━━━━━━━━━━━━━━\n👤 *الحساب:* {account_name}\n💵 *المبلغ:* {amount} ج.م (إيداع/داخل)\n🏦 *المحفظة:* {wallet_number}\n{customer_info}━━━━━━━━━━━━━━━━━━\n💰 تم زيادة رصيد الحساب تلقائياً.'
              );

              const successMsg = config.format(successTemplate, {
                account_name: account.owner_name,
                amount: incomeData.amount,
                wallet_number: incomeData.phoneNumber,
                customer_info: incomeData.customerName ? `ℹ️ *اسم العميل:* ${incomeData.customerName}\n` : '',
              });

              await sock.sendMessage(from, { text: successMsg, quoted: msg });
              logger.success(`Income transaction recorded and reply sent for phone ${incomeData.phoneNumber}.`);

            } else {
              // Message in income group is missing required phone or amount
              const hasDigits = /\d/.test(text);
              if (hasDigits || text.length > 3) {
                logger.warn(`Income message format incomplete: "${text}"`);
                const invalidMsg = config.getSync(
                  'msg_income_invalid_format',
                  null,
                  '⚠️ *صيغة معاملة الإيداع غير مكتملة:*\nيرجى إرسال المعاملة بالاسطمبات التالية:\n\n[اسم العميل - اختياري]\n[رقم التليفون]\n[المبلغ]\n\nمثال:\nاحمد\n01097245962\n5000\n\nأو:\n01097245962\n5000'
                );
                await sock.sendMessage(from, { text: invalidMsg, quoted: msg });
              }
            }

            continue; // Finish processing for income group
          }

          // ── Handle Standard Group Orders (Text) ──────────────────
          const hasPhone = /(?:\+2|002|2)?01[0125]\d{8}/.test(text);

          if (hasPhone) {
            logger.info('Detected potential text order (contains phone number). Extracting details...');
            try {
              const orderData = await extractOrderData(text, apiKey);
              if (orderData.isOrder && orderData.phoneNumber && orderData.amount) {
                logger.info(`Extracted order: Phone=${orderData.phoneNumber} | Amount=${orderData.amount} | Name=${orderData.customerName || 'N/A'}`);

                const isDup = await db.checkDuplicateOrder(orderData.phoneNumber, orderData.amount);
                if (isDup) {
                  logger.warn(`Duplicate order rejected: Phone=${orderData.phoneNumber}, Amount=${orderData.amount}`);
                  const dupMsg = config.format(
                    config.getSync('msg_duplicate_order', null, '⚠️ *تنبيه:* الطلب الخاص بالرقم ({phone_number}) بمبلغ ({amount} ج.م) مسجل بالفعل خلال الـ 24 ساعة الماضية.'),
                    { phone_number: orderData.phoneNumber, amount: orderData.amount }
                  );
                  await sock.sendMessage(from, { text: dupMsg, quoted: msg });
                } else {
                  await db.insertOrder(orderData, senderJid);
                  logger.success(`Order saved silently to DB: Phone=${orderData.phoneNumber} | Amount=${orderData.amount}`);
                }
              } else {
                logger.info(`Text analyzed but not a valid order. Ignoring.`);
              }
            } catch (err) {
              logger.error('Error processing text order:', err);
            }
          } else {
            logger.info(`[SKIP] Not an image or order text (type=${contentType || 'none'}). Ignoring.`);
          }
          continue;
        }

        // ── Image processing ─────────────────────────────────────
        if (isIncomeGroup) {
          logger.info(`[INCOME GROUP] Image received in income group (${from}). Image processing disabled for income group.`);
          const textNotice = config.getSync(
            'msg_income_image_disabled',
            null,
            '⚠️ *تنبيه:* تم إلغاء التعامل بالسكرين شوت في جروب "الداخل".\nيرجى إرسال المعاملة كرسالة نصية بالاسطمبة التالية:\n\n[اسم العميل - اختياري]\nرقم التليفون\nالمبلغ\n\nمثال:\nاحمد\n01097245962\n5000'
          );
          await sock.sendMessage(from, { text: textNotice, quoted: msg });
          continue;
        }

        logger.info(`Received image in group from: ${msg.pushName || senderJid.split('@')[0]}`);

        try {
          logger.info('Downloading image...');
          const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            { logger: waLogger, reuploadRequest: sock.updateMediaMessage }
          );

          if (!buffer) {
            throw new Error('Image download failed - empty buffer');
          }

          const mimeType = imageMsg.mimetype || 'image/jpeg';
          const captionText = imageMsg.caption || '';
          logger.success(`Image downloaded successfully (${(buffer.length / 1024).toFixed(1)} KB) | Caption: "${captionText}"`);

          // ── Analyze image with Gemini (Unified Receipt & USDT analysis) ────
          logger.info('Analyzing image with Gemini for transaction details...');
          const receiptData = await extractReceiptData(buffer, mimeType, apiKey, captionText);

          // ── 1. Handle USDT Receipt ──────────────────────────
          if (receiptData && receiptData.isUsdtReceipt && receiptData.amountUsdt) {
            const usdtData = receiptData;
            logger.info(`USDT Receipt detected! Amount: ${usdtData.amountUsdt} USDT | Rate: ${usdtData.rateEgp || 'N/A'} EGP`);

            if (!usdtData.rateEgp) {
              logger.warn('USDT detected but exchange rate (EGP/USDT) is missing from caption.');
              const noRateMsg = `⚠️ *تنبيه معاملة USDT:*\nتم استخراج المبلغ (${usdtData.amountUsdt} USDT)، ولكن لم يتبين سعر الصرف بالجنيه أسفل الصورة.\nيرجى كتابة السعر أسفل الصورة (مثال: 52 أو 52.5ج أو 52 جنيه).`;
              await sock.sendMessage(from, { text: noRateMsg, quoted: msg });
              continue;
            }

            // Duplicate check for USDT
            if (usdtData.referenceId) {
              const isDup = await db.checkDuplicateUsdt(usdtData.referenceId);
              if (isDup) {
                logger.warn(`Duplicate USDT transaction detected: ${usdtData.referenceId}`);
                const dupMsg = `⚠️ *تنبيه:* معاملة USDT ذات الرقم المرجعي (${usdtData.referenceId}) مسجلة مسبقاً في النظام.`;
                await sock.sendMessage(from, { text: dupMsg, quoted: msg });
                continue;
              }
            }

            // Save USDT transaction to DB
            await db.insertUsdtTransaction(usdtData, senderJid);

            // Send WhatsApp confirmation
            const usdtSuccessMsg = config.format(
              config.getSync('msg_usdt_success_template', null,
                '✅ *تم تسجيل معاملة USDT بنجاح!*\n━━━━━━━━━━━━━━━━━━\n💵 *المبلغ:* {amount_usdt} USDT\n💱 *سعر الصرف:* {rate_egp} ج.م / USDT\n💰 *الإجمالي بالمصري:* {total_egp} ج.م\n👤 *المستلم:* {recipient_name}\n🆔 *الرقم المرجعي:* {reference_id}\n━━━━━━━━━━━━━━━━━━\nتم تسجيل المعاملة وحساب إجمالي التحويل بنجاح.'
              ),
              {
                amount_usdt:    usdtData.amountUsdt,
                rate_egp:       usdtData.rateEgp,
                total_egp:      usdtData.totalEgp?.toLocaleString('ar-EG') || usdtData.totalEgp,
                recipient_name: usdtData.recipientName || 'غير متوفر',
                reference_id:   usdtData.referenceId   || 'غير متوفر',
              }
            );

            await sock.sendMessage(from, { text: usdtSuccessMsg, quoted: msg });
            logger.success('USDT Transaction recorded and reply sent.');
            continue;
          }

          // ── 2. Standard E-Wallet / Bank Receipt Processing ────

          // Pre-recovery: if walletNumber is missing from image, check if caption contains a phone number
          if (!receiptData.walletNumber && captionText) {
            const normalizedCaption = captionText
              .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
              .replace(/[\s\-()]/g, '');
            const captionMatch = normalizedCaption.match(/(?:\+?20|002)?(01[0125]\d{8})/);
            if (captionMatch) {
              receiptData.walletNumber = captionMatch[1];
              logger.info(`Extracted walletNumber from caption: ${receiptData.walletNumber}`);
            }
          }

          // OCR failed (missing amount or any phone number at all)
          if (!receiptData.amount || (!receiptData.walletNumber && !receiptData.recipientNumber)) {
            logger.warn(`OCR incomplete — amount=${receiptData.amount} | wallet=${receiptData.walletNumber}`);
            await db.logFailedAttempt(receiptData, 'ocr_failed', senderJid, 'Failed to extract amount or wallet number from the receipt');
            await sendAlert(sock, `Failed to parse receipt from ${msg.pushName || senderJid.split('@')[0]} - could not extract amount or wallet number.`, from);
            continue;
          }

          logger.receipt(receiptData);

          // Duplicate check
          if (receiptData.referenceId) {
            const isDup = await db.isDuplicate(receiptData.referenceId);
            if (isDup) {
              logger.warn(`Duplicate receipt detected. Reference ID: ${receiptData.referenceId}`);
              await db.logFailedAttempt(receiptData, 'duplicate', senderJid, `Duplicate reference: ${receiptData.referenceId}`);
              const dupMsg = config.format(
                config.getSync('msg_duplicate_receipt', null, '⚠️ *تنبيه:* الإيصال ذو الرقم المرجعي ({reference_id}) مسجل مسبقاً في النظام. تم منع تكرار المعاملة.'),
                { reference_id: receiptData.referenceId }
              );
              await sock.sendMessage(from, { text: dupMsg, quoted: msg });
              continue;
            }
          }

          // Account lookup with Smart Auto-Recovery
          logger.info(`Searching database for account matching wallet number: ${receiptData.walletNumber || 'N/A'}`);
          let account = receiptData.walletNumber
            ? await db.findAccountByWalletNumber(receiptData.walletNumber)
            : null;

          // Smart Recovery 1: If walletNumber is missing or unmatched, check if recipientNumber is a registered account (swapped fields)
          if (!account && receiptData.recipientNumber) {
            const recipientAccount = await db.findAccountByWalletNumber(receiptData.recipientNumber);
            if (recipientAccount) {
              logger.warn(`Wallet (${receiptData.walletNumber || 'N/A'}) unmatched, but recipientNumber (${receiptData.recipientNumber}) matched registered account (${recipientAccount.owner_name}). Auto-swapping!`);
              const oldWallet = receiptData.walletNumber;
              receiptData.walletNumber = receiptData.recipientNumber;
              receiptData.recipientNumber = oldWallet || null;
              account = recipientAccount;
            }
          }

          // Smart Recovery 2: If still unmatched, scan caption for any registered account number
          if (!account && captionText) {
            const normalizedCaption = captionText
              .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
              .replace(/[\s\-()]/g, '');
            const matches = normalizedCaption.match(/(?:\+?20|002)?(01[0125]\d{8})/g) || [];
            for (const rawMatch of matches) {
              const localMatch = rawMatch.match(/(01[0125]\d{8})$/);
              if (localMatch) {
                const captionAccount = await db.findAccountByWalletNumber(localMatch[1]);
                if (captionAccount) {
                  logger.info(`Smart Recovery: matched account (${captionAccount.owner_name}) from caption: ${localMatch[1]}`);
                  receiptData.walletNumber = localMatch[1];
                  account = captionAccount;
                  break;
                }
              }
            }
          }

          if (!account) {
            const displayWallet = receiptData.walletNumber || 'غير محدد في الصورة';
            logger.alert(`Wallet number ${displayWallet} does not match any registered account!`);
            await db.logFailedAttempt(receiptData, 'no_account', senderJid, `Wallet number ${displayWallet} not registered.`);

            const noAccMsg = config.format(
              config.getSync('msg_no_account', null, '❌ *خطأ في تسجيل المعاملة:*\nرقم المحفظة ({wallet_number}) غير مسجل في النظام البنكي.\nالمبلغ: {amount} ج.م\nالرجاء إضافة الحساب أولاً أو مراجعة الرقم.'),
              { wallet_number: displayWallet, amount: receiptData.amount }
            );
            await sock.sendMessage(from, { text: noAccMsg, quoted: msg });
            await sendAlert(sock, `Wallet number (${displayWallet}) unmatched! Amount: ${receiptData.amount} EGP`);
            continue;
          }

          logger.success(`Account matched: ${account.owner_name} (Balance: ${account.current_balance} EGP)`);

          // Determine transaction direction (income vs expense)
          const isIncomeGroup = incomeGroups.includes(from);
          const txType = isIncomeGroup ? 'income' : 'expense';

          logger.info(`Recording transaction direction as: ${txType} (isIncomeGroup: ${isIncomeGroup})`);

          // Record transaction
          await db.recordTransaction(receiptData, account.id, senderJid, txType);

          // Get updated account balance after transaction
          const updatedAccount = await db.findAccountByWalletNumber(receiptData.walletNumber);
          const remainingBalance = (updatedAccount && updatedAccount.current_balance !== undefined)
            ? updatedAccount.current_balance
            : (Number(account.current_balance || 0) - Number(receiptData.amount || 0));

          // Success reply
          const defaultTemplate = isIncomeGroup
            ? '✅ *تم تسجيل معاملة إيداع (داخل) بنجاح!*\n━━━━━━━━━━━━━━━━━━\n👤 *الحساب:* {account_name}\n💵 *المبلغ:* {amount} ج.م (إيداع/داخل)\n🏦 *المحفظة:* {wallet_number}\nℹ️ *المرسل:* {recipient_name}\n🆔 *الرقم المرجعي:* {reference_id}\n━━━━━━━━━━━━━━━━━━\n💰 تم زيادة رصيد الحساب تلقائياً.'
            : '✅ *تم تسجيل المعاملة تلقائياً بنجاح!*\n━━━━━━━━━━━━━━━━━━\n👤 *الحساب:* {account_name}\n💵 *المبلغ:* {amount} ج.م (صرف/خارج)\n🏦 *المحفظة:* {wallet_number}\n💳 *الرصيد المتبقي:* {remaining_balance} ج.م\nℹ️ *المرسل إليه:* {recipient_name}\n🆔 *الرقم المرجعي:* {reference_id}\n━━━━━━━━━━━━━━━━━━\n💰 تم تحديث الرصيد وحساب الحدود تلقائياً.';

          const templateKey = isIncomeGroup ? 'msg_income_success_template' : 'msg_success_template';

          const successMsg = config.format(
            config.getSync(templateKey, null, defaultTemplate),
            {
              account_name:      account.owner_name,
              amount:            receiptData.amount,
              wallet_number:     receiptData.walletNumber,
              remaining_balance: remainingBalance,
              recipient_name:    receiptData.recipientName || 'غير متوفر',
              reference_id:      receiptData.referenceId  || 'غير متوفر',
            }
          );

          await sock.sendMessage(from, { text: successMsg, quoted: msg });
          logger.success(`Transaction (${txType}) recorded and reply sent.`);

        } catch (err) {
          logger.error('Error processing group message/image:', err);
          await sendAlert(sock, `Technical error processing receipt image: ${err.message}`);
        }
      } catch (outerErr) {
        logger.error('Unhandled error in message handler:', outerErr);
      }
    }
  });
}

// ─── Startup ─────────────────────────────────────────────────
logger.info('Starting Hefny WhatsApp Accounting Bot...');
logger.info('Loading configuration from Supabase DB (with .env fallback)...');

config.refresh().then(async () => {
  const apiKey = await config.get('gemini_api_key', 'GEMINI_API_KEY', '');
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    logger.error('Please fill SUPABASE_URL and SUPABASE_SERVICE_KEY in .env file');
    process.exit(1);
  }

  if (!apiKey) {
    logger.warn('gemini_api_key not found in DB settings or .env. Please configure it via the Admin Settings page or .env file.');
  }

  connectToWhatsApp();
});
