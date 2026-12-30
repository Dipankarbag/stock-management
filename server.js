const nodemailer = require('nodemailer');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const path = require('path');
const db = require('./db');
require('dotenv').config();

let PDFDocument = null;
try {
    PDFDocument = require('pdfkit');
} catch (_) {
    PDFDocument = null;
}

const app = express();
app.use(cors());

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function csvCell(value) {
    let str = String(value ?? '').replace(/(\r\n|\n|\r)/g, ' ');
    if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
    }
    return `"${str.replace(/"/g, '""')}"`;
}

function sanitizeFileToken(raw, fallback) {
    const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return cleaned || fallback;
}

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

function saveBase64Image(photo, prefix, id) {
    if (!photo || typeof photo !== 'string' || !photo.startsWith('data:image')) {
        return photo;
    }
    const matches = photo.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
    if (!matches || matches.length < 3) {
        return photo;
    }
    const subtype = matches[1].toLowerCase();
    const ext = subtype === 'jpeg' ? 'jpg' : subtype;
    const safeId = sanitizeFileToken(id, String(Date.now()));
    const fileName = `${prefix}_${safeId}.${ext}`;
    const targetPath = path.join(uploadDir, fileName);
    fs.writeFileSync(targetPath, Buffer.from(matches[2].replace(/\s+/g, ''), 'base64'));
    return `/uploads/${fileName}`;
}

function buildGatePassPhotoAttachment(photoRef, rawBase64Photo) {
    try {
        const candidates = [photoRef, rawBase64Photo].filter((v) => typeof v === 'string' && v.trim());
        for (const src of candidates) {
            const trimmed = src.trim();
            if (trimmed.startsWith('data:image')) {
                const m = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i);
                if (m) {
                    const mime = m[1].toLowerCase();
                    const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                    return {
                        filename: `gatepass.${ext}`,
                        content: Buffer.from(m[2].replace(/\s+/g, ''), 'base64'),
                        contentType: mime,
                        cid: 'gp_photo'
                    };
                }
            }
            const rel = trimmed.replace(/^\/+/, '');
            const fullPath = path.resolve(__dirname, rel);
            if ((fullPath === uploadDir || fullPath.startsWith(uploadDir + path.sep)) && fs.existsSync(fullPath)) {
                const ext = path.extname(fullPath).toLowerCase();
                const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
                return {
                    filename: path.basename(fullPath),
                    path: fullPath,
                    contentType: mime,
                    cid: 'gp_photo'
                };
            }
        }
    } catch (e) {
        console.warn('[GP MAIL] photo attachment skipped:', e?.message || e);
    }
    return null;
}

async function runInTransaction(work) {
    if (typeof db.connect === 'function') {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const out = await work(client);
            await client.query('COMMIT');
            return out;
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw err;
        } finally {
            client.release();
        }
    }
    return work(db);
}

function inventoryMatchClause(itemId, itemName, idParamIdx, nameParamIdx) {
    const cleanId = String(itemId || '').trim();
    if (cleanId) {
        return {
            where: `item_id::text = $${idParamIdx}::text`,
            params: [cleanId]
        };
    }
    return {
        where: `name::text = $${nameParamIdx}::text`,
        params: [String(itemName || '')]
    };
}

// A-to-Z Normal Admin Activity Logger Middleware
app.use((req, res, next) => {
    const isTrackedMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const isApi = req.path.startsWith('/api/');
    const isAuditEndpoint = req.path.startsWith('/api/audit-logs');
    if (!isTrackedMethod || !isApi || isAuditEndpoint) return next();

    res.on('finish', () => {
        if (res.statusCode < 200 || res.statusCode >= 400) return;
        const body = req.body || {};
        const actor = body.actor || {};
        const actorName = actor.name || body.issuerName || body.receiverName || 'Admin';
        const actorEmail = actor.email || '';
        const actorRole = String(actor.role || 'ADMIN').toUpperCase();

        const summaryParts = [];
        if (body.orderId) summaryParts.push(`Order:${body.orderId}`);
        if (body.userId) summaryParts.push(`User:${body.userId}`);
        if (body.role) summaryParts.push(`Role:${body.role}`);
        if (body.id) summaryParts.push(`ID:${body.id}`);
        if (body.passNo) summaryParts.push(`PassNo:${body.passNo}`);
        if (body.itemId) summaryParts.push(`Item:${body.itemId}`);
        if (body.qty) summaryParts.push(`Qty:${body.qty}`);
        if (body.trackingNo) summaryParts.push(`Tracking:${body.trackingNo}`);
        if (req.params && req.params.id) summaryParts.push(`ParamID:${req.params.id}`);
        if (req.params && req.params.orderId) summaryParts.push(`OrderID:${req.params.orderId}`);
        if (req.params && req.params.userId) summaryParts.push(`UserID:${req.params.userId}`);

        const details = `${req.method} ${req.path}${summaryParts.length ? ' (' + summaryParts.join(', ') + ')' : ''}`;
        db.query(
            `INSERT INTO admin_audit_logs (actor_name, actor_email, actor_role, action_type, details)
             VALUES ($1, $2, $3, $4, $5)`,
            [actorName, actorEmail, actorRole, 'A2Z_ACTIVITY', details]
        ).catch(() => {});
    });

    next();
});

// Single authoritative GET /api/audit-logs
app.get('/api/audit-logs', async (req, res) => {
    try {
        const roleFilter = String(req.query.role || '').toUpperCase();
        let query = `
            SELECT id, actor_name, actor_email, actor_role, action_type, details, created_at
            FROM admin_audit_logs
        `;
        const params = [];

        if (roleFilter === 'NORMAL_ADMIN') {
            query += ` WHERE UPPER(actor_role) IN ('NORMAL_ADMIN', 'SUB_ADMIN')`;
        } else if (roleFilter === 'MASTER_ADMIN') {
            query += ` WHERE UPPER(actor_role) IN ('ADMIN', 'MASTER_ADMIN')`;
        }

        query += ` ORDER BY created_at DESC, id DESC LIMIT 1000`;
        const result = await db.query(query, params);
        res.json({ success: true, logs: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.use(express.static(__dirname));

// Nodemailer Transporter Setup (uses .env credentials without hardcoded password fallback)
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

// Promise-based sendAutoEmail with optional attachments support
function sendAutoEmail(toEmail, subject, message, htmlContent, attachments) {
    if (!toEmail) {
        return Promise.resolve(null);
    }
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        return Promise.reject(new Error('EMAIL_USER or EMAIL_PASS is missing in environment'));
    }

    const mailOptions = {
        from: process.env.EMAIL_USER,
        to: toEmail,
        subject: subject,
        text: message
    };
    if (htmlContent) {
        mailOptions.html = htmlContent;
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
        mailOptions.attachments = attachments;
    }

    return new Promise((resolve, reject) => {
        transporter.sendMail(mailOptions, (error, info) => {
            if (error) {
                console.log('Email error:', error);
                reject(error);
            } else {
                console.log('Email sent: ' + info.response);
                resolve(info);
            }
        });
    });
}

// Format "Issued Items List" emails as Excel-style All Borders HTML table
(function () {
    const origSendMail = transporter.sendMail.bind(transporter);

    function buildIssuedItemsHtmlTable(text) {
        const lines = String(text || '').split(/\r?\n/);
        const itemRegex = /^\s*\d+\.\s*Item:\s*(.*?)\s*\|\s*Qty:\s*(.*?)\s*\|\s*Order ID:\s*(.*?)\s*$/i;
        const rows = [];

        for (const line of lines) {
            const m = line.match(itemRegex);
            if (m) {
                rows.push({
                    sr: rows.length + 1,
                    item: m[1].trim(),
                    qty: m[2].trim(),
                    orderId: m[3].trim()
                });
            }
        }

        if (rows.length === 0) return null;

        const bodyRowsHtml = rows.map((r) => `
            <tr>
                <td style="border:1px solid #1f2937;padding:7px 10px;text-align:center;">${escapeHtml(r.sr)}</td>
                <td style="border:1px solid #1f2937;padding:7px 10px;">${escapeHtml(r.item)}</td>
                <td style="border:1px solid #1f2937;padding:7px 10px;text-align:center;">${escapeHtml(r.qty)}</td>
                <td style="border:1px solid #1f2937;padding:7px 10px;font-family:monospace;">${escapeHtml(r.orderId)}</td>
            </tr>
        `).join('');

        const markerIdx = lines.findIndex((l) => l.includes('Issued Items List:'));
        const introLines = lines
            .slice(0, markerIdx >= 0 ? markerIdx : lines.length)
            .filter((l) => l.trim() !== '')
            .map((l) => `<p style="margin:0 0 8px 0;font-family:Calibri,Arial,sans-serif;font-size:14px;">${escapeHtml(l)}</p>`)
            .join('');

        const outroMatch = text.match(/Thank you,[\s\S]*$/i);
        const outroHtml = outroMatch
            ? `<p style="margin:12px 0 0 0;font-family:Calibri,Arial,sans-serif;font-size:14px;white-space:pre-line;">${escapeHtml(outroMatch[0])}</p>`
            : '';

        return `
            <div style="font-family:Calibri,Arial,sans-serif;color:#111827;">
                ${introLines}
                <p style="margin:0 0 6px 0;font-weight:bold;font-size:14px;">Issued Items List:</p>
                <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #1f2937;font-family:Calibri,Arial,sans-serif;font-size:13px;min-width:520px;">
                    <thead>
                        <tr style="background:#e5e7eb;font-weight:bold;">
                            <th style="border:1px solid #1f2937;padding:7px 10px;text-align:center;">S.No</th>
                            <th style="border:1px solid #1f2937;padding:7px 10px;text-align:left;">Item Name</th>
                            <th style="border:1px solid #1f2937;padding:7px 10px;text-align:center;">Qty</th>
                            <th style="border:1px solid #1f2937;padding:7px 10px;text-align:left;">Order ID</th>
                        </tr>
                    </thead>
                    <tbody>${bodyRowsHtml}</tbody>
                </table>
                ${outroHtml}
            </div>
        `;
    }

    transporter.sendMail = function (mailOptions, callback) {
        if (mailOptions && !mailOptions.html && typeof mailOptions.text === 'string' && mailOptions.text.includes('Issued Items List:')) {
            const htmlTable = buildIssuedItemsHtmlTable(mailOptions.text);
            if (htmlTable) {
                mailOptions = { ...mailOptions, html: htmlTable };
            }
        }
        return origSendMail(mailOptions, callback);
    };
})();

function appendAdminSignature(message, actorName) {
    const cleanName = (actorName && String(actorName).trim()) || 'System Admin';
    const baseText = String(message || '').trim();
    if (/thank you,?\s*$/i.test(baseText)) {
        return `${baseText}\n${cleanName}`;
    }
    if (/thank you,?\s*\n.*$/i.test(baseText)) {
        return baseText.replace(/(thank you,?\s*\n).*$/i, `$1${cleanName}`);
    }
    return `${baseText}\n\nThank you,\n${cleanName}`;
}

async function logAuditAction(actor, actionType, details) {
    try {
        const actorName = (actor && (actor.name || actor.issuerName)) || 'System Admin';
        const actorEmail = (actor && actor.email) || '';
        const actorRole = (actor && actor.role) || 'ADMIN';
        await db.query(
            `INSERT INTO admin_audit_logs (actor_name, actor_email, actor_role, action_type, details)
             VALUES ($1, $2, $3, $4, $5)`,
            [actorName, actorEmail, actorRole, actionType, details || '']
        );
    } catch (err) {
        console.log('Audit log insert skipped/error:', err.message);
    }
}

// Helper: Generate auto-increment Gate Pass No like RGP-2026-001 / NRGP-2026-001
async function generateNextGatePassNo(type, client = db) {
    const cleanType = String(type || 'NRGP').toUpperCase() === 'RGP' ? 'RGP' : 'NRGP';
    const year = new Date().getFullYear();
    const prefix = `${cleanType}-${year}-`;
    const res = await client.query(
        `SELECT pass_no FROM gate_pass WHERE pass_no LIKE $1 ORDER BY pass_no DESC LIMIT 1`,
        [`${prefix}%`]
    );
    let nextSeq = 1;
    if (res.rows && res.rows.length > 0 && res.rows[0].pass_no) {
        const parts = String(res.rows[0].pass_no).split('-');
        const lastNum = parseInt(parts[parts.length - 1], 10);
        if (!Number.isNaN(lastNum)) nextSeq = lastNum + 1;
    }
    return `${prefix}${String(nextSeq).padStart(3, '0')}`;
}

// Helper: Build exact A4 Print Format HTML for Email (with inline photo & remarks box)
function buildGatePassA4EmailHtml(gp) {
    const type = String(gp.type || 'NRGP').toUpperCase();
    const isNRGP = type === 'NRGP';
    const isRGP = type === 'RGP';

    const rawTs = gp.timestamp || gp.created_at || new Date().toISOString();
    let datePart = '';
    let timePart = '---';

    const parsedDate = new Date(rawTs);
    if (!Number.isNaN(parsedDate.getTime()) && String(rawTs).includes('T')) {
        datePart = parsedDate.toISOString().slice(0, 10);
        timePart = parsedDate.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });
    } else if (String(rawTs).includes(',')) {
        const p = String(rawTs).split(',');
        datePart = p[0].trim();
        timePart = p.slice(1).join(',').trim() || '---';
    } else {
        datePart = String(rawTs).trim() || new Date().toISOString().slice(0, 10);
    }

    let itemsHtml = '';
    if (Array.isArray(gp.items) && gp.items.length > 0) {
        itemsHtml = gp.items.map((it, idx) =>
            `<div style="margin-bottom:3px;"><b>${idx + 1}.</b> ${escapeHtml(it.name || '')} — <b>Qty:</b> ${escapeHtml(it.qty || '')}</div>`
        ).join('');
    } else {
        itemsHtml = `<div>${escapeHtml(gp.desc || gp.description || '---')}</div>`;
    }

    const cleanRequester = String(gp.requester || '---').replace(/\s*\([^)]*\)\s*$/, '').trim() || '---';

    const photoBoxHtml = gp.hasPhoto
        ? `<img src="cid:gp_photo" alt="Item Photo" style="max-width:100%;max-height:145px;object-fit:contain;border:1px solid #cbd5e1;border-radius:4px;display:block;margin:0 auto;" />`
        : `<div style="font-size:11px;color:#94a3b8;text-align:center;padding:24px 8px;border:1px dashed #cbd5e1;border-radius:4px;">No Photo Attached</div>`;

    return `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:794px;margin:0 auto;padding:24px;border:1px solid #cbd5e1;border-radius:10px;background:#ffffff;">
        <table width="100%" cellpadding="0" cellspacing="0" style="border-bottom:2px solid #1e293b;padding-bottom:12px;margin-bottom:16px;">
            <tr>
                <td width="52" valign="middle">
                    <div style="width:42px;height:42px;line-height:42px;text-align:center;background:#dbeafe;color:#1d4ed8;border-radius:10px;font-size:20px;font-weight:700;">&#128203;</div>
                </td>
                <td valign="middle">
                    <div style="font-size:20px;font-weight:800;color:#0f172a;letter-spacing:-0.01em;">GATE PASS MANAGEMENT (RGP / NRGP)</div>
                    <div style="font-size:11px;font-weight:600;letter-spacing:0.06em;color:#64748b;text-transform:uppercase;">Official Gate Pass Form / Material Movement Permit</div>
                </td>
            </tr>
        </table>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px;">
            <tr>
                <td></td>
                <td width="330" style="border:1px solid #94a3b8;border-radius:8px;overflow:hidden;">
                    <div style="padding:7px 12px;border-bottom:1px solid #cbd5e1;background:#f8fafc;font-size:12px;font-weight:700;">
                        PASS NO: <span style="font-family:monospace;color:#1d4ed8;">${escapeHtml(gp.passNo || gp.pass_no || gp.id || '---')}</span>
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:12px;">
                        <tr>
                            <td width="56%" style="padding:7px 12px;border-right:1px solid #cbd5e1;"><b>DATE:</b> ${escapeHtml(datePart)}</td>
                            <td width="44%" style="padding:7px 12px;"><b>TIME:</b> ${escapeHtml(timePart)}</td>
                        </tr>
                    </table>
                </td>
            </tr>
        </table>

        <div style="border:1px solid #94a3b8;border-radius:8px;overflow:hidden;margin-bottom:16px;">
            <div style="background:#eff6ff;border-bottom:1px solid #94a3b8;padding:8px 12px;font-size:12px;font-weight:800;text-transform:uppercase;color:#1e293b;">
                <span style="display:inline-block;width:6px;height:14px;background:#2563eb;border-radius:2px;margin-right:8px;vertical-align:middle;"></span>Gate Pass Details
            </div>
            <table width="100%" cellpadding="10" cellspacing="0" style="border-collapse:collapse;font-size:12px;">
                <tr>
                    <td width="33.3%" valign="top" style="border-right:1px solid #cbd5e1;border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Type (RGP / NRGP)</div>
                        <div style="font-weight:700;margin-bottom:4px;">${isNRGP ? '&#9745;' : '&#9744;'} NRGP (Non-Returnable)</div>
                        <div style="font-weight:700;">${isRGP ? '&#9745;' : '&#9744;'} RGP (Returnable)</div>
                    </td>
                    <td width="33.3%" valign="top" style="border-right:1px solid #cbd5e1;border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">To Location</div>
                        <div style="font-size:13px;font-weight:700;">${escapeHtml(gp.location || '---')}</div>
                    </td>
                    <td width="33.4%" valign="top" style="border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Goods Description</div>
                        <div style="font-size:13px;font-weight:700;">${itemsHtml}</div>
                    </td>
                </tr>
                <tr>
                    <td valign="top" style="border-right:1px solid #cbd5e1;border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Quantity</div>
                        <div style="font-size:14px;font-weight:800;color:#1d4ed8;">${escapeHtml(gp.qty || '---')}</div>
                    </td>
                    <td valign="top" style="border-right:1px solid #cbd5e1;border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Item Number</div>
                        <div style="font-size:13px;font-weight:700;font-family:monospace;">${escapeHtml(gp.itemNo || gp.item_no || '---')}</div>
                    </td>
                    <td valign="top" style="border-bottom:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Requester Name</div>
                        <div style="font-size:13px;font-weight:700;">${escapeHtml(cleanRequester)}</div>
                    </td>
                </tr>
                <tr>
                    <td valign="top" style="border-right:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Receiver &amp; Mobile</div>
                        <div style="font-size:13px;font-weight:700;">${escapeHtml(gp.receiverMobile || gp.receiver_mobile || '---')}</div>
                    </td>
                    <td valign="top" style="border-right:1px solid #cbd5e1;">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Security Check By Name</div>
                        <div style="font-size:13px;font-weight:700;">${escapeHtml(gp.security || '---')}</div>
                    </td>
                    <td valign="top">
                        <div style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Approval Name</div>
                        <div style="font-size:13px;font-weight:700;">${escapeHtml(gp.approval || '---')}</div>
                    </td>
                </tr>
            </table>
        </div>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:28px;">
            <tr>
                <td width="35%" valign="top" style="padding-right:8px;">
                    <div style="border:1px solid #94a3b8;border-radius:8px;overflow:hidden;">
                        <div style="background:#f8fafc;border-bottom:1px solid #cbd5e1;padding:6px 10px;font-size:10px;font-weight:700;text-transform:uppercase;color:#475569;">Item Photo / Attachment</div>
                        <div style="padding:10px;background:#ffffff;min-height:150px;">${photoBoxHtml}</div>
                    </div>
                </td>
                <td width="65%" valign="top" style="padding-left:8px;">
                    <div style="border:1px solid #94a3b8;border-radius:8px;overflow:hidden;">
                        <div style="background:#f8fafc;border-bottom:1px solid #cbd5e1;padding:6px 10px;font-size:10px;font-weight:700;text-transform:uppercase;color:#475569;">Purpose / Remarks</div>
                        <div style="padding:12px;background:#ffffff;min-height:150px;">
                            <div style="border-bottom:1px solid #cbd5e1;height:28px;margin-bottom:8px;"></div>
                            <div style="border-bottom:1px solid #cbd5e1;height:28px;margin-bottom:8px;"></div>
                            <div style="border-bottom:1px solid #cbd5e1;height:28px;margin-bottom:8px;"></div>
                            <div style="border-bottom:1px solid #cbd5e1;height:28px;"></div>
                        </div>
                    </div>
                </td>
            </tr>
        </table>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;text-align:center;font-size:11px;font-weight:700;color:#334155;">
            <tr>
                <td width="33.3%" style="padding:0 12px;"><div style="border-top:1px solid #64748b;padding-top:6px;">REQUESTER SIGNATURE</div></td>
                <td width="33.3%" style="padding:0 12px;"><div style="border-top:1px solid #64748b;padding-top:6px;">SECURITY OFFICER SIGNATURE &amp; STAMP</div></td>
                <td width="33.4%" style="padding:0 12px;"><div style="border-top:1px solid #64748b;padding-top:6px;">AUTHORISED SIGNATORY</div></td>
            </tr>
        </table>

        <div style="margin-top:24px;text-align:center;">
            <span style="display:inline-block;background:#2563eb;color:#ffffff;font-size:12px;font-weight:800;padding:5px 22px;border-radius:4px 4px 0 0;letter-spacing:0.06em;">GATE PASS COPY</span>
            <div style="font-size:10px;color:#64748b;margin-top:4px;text-transform:uppercase;letter-spacing:0.08em;">For Office &amp; Security Use Only</div>
        </div>
    </div>
    `;
}

// Helper: Build A4 PDF Buffer if pdfkit is installed; otherwise returns null safely
function buildGatePassA4PdfBuffer(gp) {
    if (!PDFDocument) return Promise.resolve(null);

    return new Promise((resolve, reject) => {
        try {
            const doc = new PDFDocument({ size: 'A4', margin: 36 });
            const chunks = [];
            doc.on('data', (chunk) => chunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', reject);

            const type = String(gp.type || 'NRGP').toUpperCase();
            const cleanRequester = String(gp.requester || '---').replace(/\s*\([^)]*\)\s*$/, '').trim() || '---';

            doc.fontSize(16).font('Helvetica-Bold').text('GATE PASS MANAGEMENT (RGP / NRGP)');
            doc.fontSize(9).font('Helvetica').fillColor('#475569').text('Official Gate Pass Form / Material Movement Permit');
            doc.moveDown(0.75);

            doc.fillColor('#0f172a').fontSize(10);
            doc.text(`Pass No: ${gp.passNo || gp.id || '---'}`);
            doc.text(`Timestamp: ${gp.timestamp || new Date().toLocaleString()}`);
            doc.text(`Type: ${type}`);
            doc.text(`To Location: ${gp.location || '---'}`);
            doc.text(`Total Quantity: ${gp.qty || '---'}`);
            doc.text(`Item Number: ${gp.itemNo || '---'}`);
            doc.text(`Requester Name: ${cleanRequester}`);
            doc.text(`Receiver & Mobile: ${gp.receiverMobile || '---'}`);
            doc.text(`Receiver Email: ${gp.receiver_email || gp.receiverEmail || '---'}`);
            doc.text(`Security Check By: ${gp.security || '---'}`);
            doc.text(`Approval Name: ${gp.approval || '---'}`);
            doc.moveDown(0.5);
            doc.font('Helvetica-Bold').text('Goods Description:');
            doc.font('Helvetica');

            if (Array.isArray(gp.items) && gp.items.length > 0) {
                gp.items.forEach((it, idx) => {
                    doc.text(`${idx + 1}. ${it.name || ''} (Qty: ${it.qty || ''})`);
                });
            } else {
                doc.text(gp.desc || gp.description || '---');
            }

            doc.moveDown(2.5);
            doc.fontSize(9).text('Requester Signature          Security Officer Signature & Stamp          Authorised Signatory');
            doc.end();
        } catch (err) {
            reject(err);
        }
    });
}

async function initDB() {
    try {
        await db.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(50) UNIQUE NOT NULL,
                name VARCHAR(100),
                email VARCHAR(100) UNIQUE,
                password VARCHAR(100),
                dept VARCHAR(100),
                phone VARCHAR(50),
                role VARCHAR(20) DEFAULT 'USER',
                status VARCHAR(20) DEFAULT 'ACTIVE'
            );

            CREATE TABLE IF NOT EXISTS inventory (
                item_id VARCHAR(50) PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                category VARCHAR(100) NOT NULL,
                unit VARCHAR(20) DEFAULT 'pcs',
                opening INT DEFAULT 0,
                received INT DEFAULT 0,
                issued INT DEFAULT 0,
                current INT DEFAULT 0,
                last_date DATE DEFAULT CURRENT_DATE
            );

            CREATE TABLE IF NOT EXISTS orders (
                id SERIAL PRIMARY KEY,
                order_id VARCHAR(50) UNIQUE NOT NULL,
                user_name VARCHAR(100),
                issuer_name VARCHAR(100) DEFAULT 'System Admin',
                item_id VARCHAR(50),
                item_name VARCHAR(100),
                category VARCHAR(100),
                qty INT,
                time_str VARCHAR(50),
                date_only DATE DEFAULT CURRENT_DATE,
                status VARCHAR(50) DEFAULT 'UNDER PROCESS'
            );

            CREATE TABLE IF NOT EXISTS received_logs (
                id SERIAL PRIMARY KEY,
                item_id VARCHAR(50),
                receiver_name VARCHAR(100),
                qty INT,
                date_only DATE,
                time_str VARCHAR(50)
            );

            CREATE TABLE IF NOT EXISTS couriers (
                id VARCHAR(50) PRIMARY KEY,
                user_name VARCHAR(100),
                date VARCHAR(50),
                company VARCHAR(100),
                tracking_no VARCHAR(100),
                from_details TEXT,
                to_details TEXT,
                photo TEXT,
                status VARCHAR(50) DEFAULT 'DISPATCHED'
            );

            CREATE TABLE IF NOT EXISTS outgoing_parcels (
                id VARCHAR(50) PRIMARY KEY,
                user_name VARCHAR(100),
                from_details TEXT,
                to_details TEXT,
                courier_company VARCHAR(100),
                tracking_no VARCHAR(100) DEFAULT 'PENDING ADMIN ASSIGNMENT',
                date VARCHAR(50),
                status VARCHAR(50) DEFAULT 'PENDING TRACKING'
            );

            CREATE TABLE IF NOT EXISTS key_requests (
                id VARCHAR(50) PRIMARY KEY,
                user_name VARCHAR(100),
                key_name VARCHAR(100),
                return_date VARCHAR(50),
                keys_held TEXT,
                reason TEXT,
                date VARCHAR(50),
                status VARCHAR(50) DEFAULT 'PENDING'
            );

            CREATE TABLE IF NOT EXISTS complaints (
                id SERIAL PRIMARY KEY,
                complaint_id VARCHAR(50) UNIQUE NOT NULL,
                user_name VARCHAR(100) NOT NULL,
                issue TEXT NOT NULL,
                location VARCHAR(255) NOT NULL,
                status VARCHAR(30) DEFAULT 'PENDING',
                date VARCHAR(50)
            );

            CREATE TABLE IF NOT EXISTS bill_tracking (
                id VARCHAR(50) PRIMARY KEY,
                rec_date VARCHAR(50),
                vendor VARCHAR(100),
                handover VARCHAR(100),
                bill_no VARCHAR(100),
                bill_date VARCHAR(50),
                amount VARCHAR(50),
                remark TEXT,
                status VARCHAR(50),
                mode VARCHAR(50)
            );

            CREATE TABLE IF NOT EXISTS material_inward (
                id VARCHAR(50) PRIMARY KEY,
                gate_no VARCHAR(50),
                description TEXT,
                qty VARCHAR(50),
                party VARCHAR(100),
                doc_no VARCHAR(100),
                mode VARCHAR(50),
                receiver VARCHAR(100),
                photo TEXT,
                timestamp VARCHAR(100)
            );

            CREATE TABLE IF NOT EXISTS gate_pass (
                id VARCHAR(50) PRIMARY KEY,
                pass_no VARCHAR(100),
                type VARCHAR(20),
                location VARCHAR(100),
                description TEXT,
                qty VARCHAR(50),
                item_no VARCHAR(50),
                requester VARCHAR(100),
                receiver_mobile VARCHAR(100),
                receiver_email VARCHAR(150),
                security VARCHAR(100),
                photo TEXT,
                approval VARCHAR(100),
                items_json TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS feature_access (
                user_id VARCHAR(50) PRIMARY KEY,
                bill BOOLEAN DEFAULT FALSE,
                inward BOOLEAN DEFAULT FALSE,
                gate BOOLEAN DEFAULT FALSE
            );

            CREATE TABLE IF NOT EXISTS admin_audit_logs (
                id SERIAL PRIMARY KEY,
                actor_name VARCHAR(150) NOT NULL,
                actor_email VARCHAR(150),
                actor_role VARCHAR(50),
                action_type VARCHAR(100) NOT NULL,
                details TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await db.query(`ALTER TABLE gate_pass ADD COLUMN IF NOT EXISTS pass_no VARCHAR(100);`).catch(() => {});
        await db.query(`ALTER TABLE gate_pass ADD COLUMN IF NOT EXISTS receiver_email VARCHAR(150);`).catch(() => {});
        await db.query(`ALTER TABLE gate_pass ADD COLUMN IF NOT EXISTS items_json TEXT;`).catch(() => {});
        await db.query(`ALTER TABLE gate_pass ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();`).catch(() => {});

        const adminCheck = await db.query("SELECT * FROM users WHERE role = 'ADMIN'");
        if (adminCheck.rows.length === 0) {
            await db.query(`
                INSERT INTO users (user_id, name, email, password, dept, phone, role, status)
                VALUES ('USR-001', 'System Admin', 'dipankardag1987@gmail.com', '123', 'IT & Admin', '+91 9876543210', 'ADMIN', 'ACTIVE')
                ON CONFLICT (email) DO NOTHING;
            `);
        }

        console.log('Database Tables Verified & Ready!');
    } catch (err) {
        console.error('Init DB Error:', err.message);
    }
}
initDB();

app.get('/', (req, res) => {
    const stock4 = path.join(__dirname, 'stock_4.html');
    if (fs.existsSync(stock4)) {
        return res.sendFile(stock4);
    }
    return res.sendFile(path.join(__dirname, 'stock.html'));
});

// GET ALL STATE API
app.get('/api/state', async (req, res) => {
    try {
        const users = await db.query('SELECT * FROM users ORDER BY id ASC');
        const inventory = await db.query('SELECT * FROM inventory');
        const orders = await db.query('SELECT * FROM orders');
        const receivedLogs = await db.query('SELECT * FROM received_logs');
        const couriers = await db.query('SELECT * FROM couriers');
        const outgoing = await db.query('SELECT * FROM outgoing_parcels ORDER BY id DESC');
        const keys = await db.query('SELECT * FROM key_requests ORDER BY id DESC');
        const complaints = await db.query('SELECT * FROM complaints ORDER BY id DESC');
        const bills = await db.query('SELECT * FROM bill_tracking ORDER BY id DESC');
        const inward = await db.query('SELECT * FROM material_inward ORDER BY id DESC');
        const gatePass = await db.query('SELECT * FROM gate_pass ORDER BY created_at DESC NULLS LAST, id DESC');
        const access = await db.query('SELECT * FROM feature_access');

        let formattedAccess = {};
        if (access.rows) {
            access.rows.forEach(row => {
                formattedAccess[row.user_id] = { bill: row.bill, inward: row.inward, gate: row.gate };
            });
        }

        res.json({
            users: users.rows || [],
            inventory: inventory.rows || [],
            orders: orders.rows || [],
            receivedLogs: receivedLogs.rows || [],
            couriers: couriers.rows || [],
            outgoingParcels: outgoing.rows || [],
            keys: keys.rows || [],
            complaints: complaints.rows || [],
            billTracking: bills.rows || [],
            materialInward: inward.rows || [],
            gatePass: gatePass.rows || [],
            featureAccess: formattedAccess
        });
    } catch (err) {
        console.error('State API Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Safe date parser for read-only date-wise report filtering
function parseReportDateISO(value) {
    if (!value) return null;
    const raw = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
        return raw.slice(0, 10);
    }
    const slashMatch = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (slashMatch) {
        const first = parseInt(slashMatch[1], 10);
        const second = parseInt(slashMatch[2], 10);
        const year = slashMatch[3];
        let month = first;
        let day = second;
        if (first > 12 && second <= 12) {
            day = first;
            month = second;
        }
        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
        const y = parsed.getFullYear();
        const m = String(parsed.getMonth() + 1).padStart(2, '0');
        const d = String(parsed.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    return null;
}

// REPORT API: MATERIAL INWARD
app.get('/api/reports/material-inward', async (req, res) => {
    try {
        const fromDate = String(req.query.from || '').trim();
        const toDate = String(req.query.to || '').trim();
        const modeFilter = String(req.query.mode || 'ALL').trim().toUpperCase();
        const partyFilter = String(req.query.party || '').trim().toLowerCase();

        const result = await db.query('SELECT * FROM material_inward ORDER BY id DESC');
        const allRows = result.rows || [];

        const filteredRows = allRows.filter((row) => {
            if (modeFilter && modeFilter !== 'ALL' && String(row.mode || '').toUpperCase() !== modeFilter) return false;
            if (partyFilter) {
                const hay = `${row.party || ''} ${row.receiver || ''} ${row.doc_no || ''} ${row.gate_no || ''}`.toLowerCase();
                if (!hay.includes(partyFilter)) return false;
            }
            if (!fromDate && !toDate) return true;
            const rowISO = parseReportDateISO(row.timestamp || row.created_at || row.date);
            if (!rowISO) return false;
            if (fromDate && rowISO < fromDate) return false;
            if (toDate && rowISO > toDate) return false;
            return true;
        });

        const totalQty = filteredRows.reduce((sum, r) => sum + (parseFloat(r.qty) || 0), 0);
        res.json({ success: true, from: fromDate || null, to: toDate || null, count: filteredRows.length, totalQty, rows: filteredRows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// REPORT API: GATE PASS (RGP / NRGP)
app.get('/api/reports/gate-pass', async (req, res) => {
    try {
        const fromDate = String(req.query.from || '').trim();
        const toDate = String(req.query.to || '').trim();
        const typeFilter = String(req.query.type || 'ALL').trim().toUpperCase();
        const searchFilter = String(req.query.search || '').trim().toLowerCase();

        const result = await db.query('SELECT * FROM gate_pass ORDER BY created_at DESC NULLS LAST, id DESC');
        const allRows = result.rows || [];

        const filteredRows = allRows.filter((row) => {
            if (typeFilter && typeFilter !== 'ALL' && String(row.type || '').toUpperCase() !== typeFilter) return false;
            if (searchFilter) {
                const hay = `${row.id || ''} ${row.pass_no || ''} ${row.location || ''} ${row.description || ''} ${row.item_no || ''} ${row.requester || ''} ${row.receiver_mobile || ''} ${row.receiver_email || ''} ${row.security || ''} ${row.approval || ''}`.toLowerCase();
                if (!hay.includes(searchFilter)) return false;
            }
            if (!fromDate && !toDate) return true;
            const rowISO = parseReportDateISO(row.created_at || row.timestamp || row.date);
            if (!rowISO) return false;
            if (fromDate && rowISO < fromDate) return false;
            if (toDate && rowISO > toDate) return false;
            return true;
        });

        const totalQty = filteredRows.reduce((sum, r) => sum + (parseFloat(r.qty) || 0), 0);
        const rgpCount = filteredRows.filter(r => String(r.type || '').toUpperCase() === 'RGP').length;
        const nrgpCount = filteredRows.filter(r => String(r.type || '').toUpperCase() === 'NRGP').length;

        res.json({ success: true, from: fromDate || null, to: toDate || null, type: typeFilter, count: filteredRows.length, rgpCount, nrgpCount, totalQty, rows: filteredRows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// USER LOGIN (safe null/trim guard)
app.post('/api/users/login', async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '').trim();
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Username and password are required' });
    }
    try {
        const query = 'SELECT * FROM users WHERE (LOWER(email) = LOWER($1) OR LOWER(name) = LOWER($1)) AND password = $2';
        const result = await db.query(query, [username, password]);
        if (result.rows.length > 0) {
            const user = result.rows[0];
            if (user.email) {
                sendAutoEmail(
                    user.email,
                    'Login Alert - Stock Inventory System',
                    `Hello ${user.name},\n\nYou have successfully logged into the Inventory Portal at ${new Date().toLocaleString()}.`
                ).catch(() => {});
            }
            res.json({ success: true, user: user });
        } else {
            res.json({ success: false });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// FORGOT PASSWORD
app.post('/api/users/forgot-password', async (req, res) => {
    const { email } = req.body;
    try {
        if (!email) return res.status(400).json({ success: false, message: 'Email address is required.' });
        const userQuery = await db.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email.trim()]);
        if (userQuery.rows.length === 0) return res.json({ success: false, message: 'This email address is not registered in our system.' });
        const user = userQuery.rows[0];
        sendAutoEmail(
            user.email,
            'Password Recovery - Stock Inventory System',
            `Hello ${user.name},\n\nYour Login Credentials:\nUser ID: ${user.user_id}\nRegistered Email: ${user.email}\nPassword: ${user.password}\n\nPlease keep your credentials safe.`
        ).catch(() => {});
        res.json({ success: true, message: 'Your password has been successfully sent to your registered email.' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// USER REGISTER (no silent overwrite on existing email)
app.post('/api/users/register', async (req, res) => {
    const { userId, name, email, password, dept, phone, role, status } = req.body;
    try {
        const existing = await db.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)', [String(email || '').trim()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ success: false, message: 'This Email ID is already registered!' });
        }
        const query = `
            INSERT INTO users (user_id, name, email, password, dept, phone, role, status)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING *;
        `;
        const values = [userId || `USR-${Math.floor(100+Math.random()*900)}`, name, email, password, dept, phone, role || 'USER', status || 'ACTIVE'];
        const result = await db.query(query, values);
        sendAutoEmail(email, 'Account Registered Successfully - Stock Inventory System', `Hello ${name},\n\nYour account has been registered. Your User ID is: ${result.rows[0].user_id}`).catch(() => {});
        res.json({ success: true, user: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// COMPLAINTS API
app.post('/api/complaints/add', async (req, res) => {
    const { userName, issue, location } = req.body;
    try {
        const complaintId = `CMP-${Math.floor(1000 + Math.random() * 9000)}`;
        const dateStr = new Date().toISOString().split('T')[0];
        const result = await db.query(
            `INSERT INTO complaints (complaint_id, user_name, issue, location, status, date) VALUES ($1, $2, $3, $4, 'PENDING', $5) RETURNING *;`,
            [complaintId, userName || 'User', issue, location, dateStr]
        );
        res.json({ success: true, complaint: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/complaints/status', async (req, res) => {
    const { complaintId, status, actor } = req.body;
    try {
        const result = await db.query(`UPDATE complaints SET status = $1 WHERE complaint_id = $2 RETURNING *;`, [status, complaintId]);
        await logAuditAction(actor, 'COMPLAINT_STATUS', `Complaint ${complaintId} marked ${status}`);
        res.json({ success: true, complaint: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// KEY MANAGEMENT API
app.post('/api/keys/request', async (req, res) => {
    const { id, userName, keyName, returnDate, keysHeld, reason, date, status } = req.body;
    try {
        const result = await db.query(
            `INSERT INTO key_requests (id, user_name, key_name, return_date, keys_held, reason, date, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *;`,
            [id, userName, keyName, returnDate, keysHeld, reason, date || new Date().toISOString().split('T')[0], status || 'PENDING']
        );
        res.json({ success: true, keyRequest: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/keys/process', async (req, res) => {
    const { id, action, actor } = req.body;
    try {
        let newStatus = action === 'ISSUE' ? 'ISSUED' : (action === 'RETURN' ? 'RETURNED' : 'PENDING');
        const result = await db.query('UPDATE key_requests SET status = $1 WHERE id = $2 RETURNING *;', [newStatus, id]);
        await logAuditAction(actor, 'KEY_PROCESS', `Key request ${id} -> ${newStatus}`);
        res.json({ success: true, keyRequest: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/users/status', async (req, res) => {
    const { userId, status, actor } = req.body;
    try {
        const result = await db.query('UPDATE users SET status = $1 WHERE user_id = $2 RETURNING *;', [status, userId]);
        await logAuditAction(actor, 'USER_STATUS', `User ${userId} status -> ${status}`);
        res.json({ success: true, user: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users/role', async (req, res) => {
    const { userId, role, actor } = req.body;
    const allowedRoles = ['USER', 'NORMAL_ADMIN', 'SUB_ADMIN', 'ADMIN', 'MASTER_ADMIN'];
    if (!userId || !allowedRoles.includes(role)) return res.status(400).json({ success: false, message: 'Invalid userId or role' });
    try {
        const result = await db.query('UPDATE users SET role = $1 WHERE user_id = $2 RETURNING *;', [role, userId]);
        if (!result.rows || result.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
        await logAuditAction(actor, 'ROLE_UPDATE', `User ${userId} role changed to ${role}`);
        res.json({ success: true, user: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/users/delete/:userId', async (req, res) => {
    try {
        await db.query('DELETE FROM users WHERE user_id = $1', [req.params.userId]);
        res.json({ success: true, message: 'User deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/orders/create', async (req, res) => {
    const { orderId, user, itemId, itemName, category, qty, timeStr, dateOnly } = req.body;
    try {
        const result = await db.query(
            `INSERT INTO orders (order_id, user_name, issuer_name, item_id, item_name, category, qty, time_str, date_only, status)
             VALUES ($1, $2, 'System Admin', $3, $4, $5, $6, $7, $8, 'UNDER PROCESS') RETURNING *;`,
            [orderId, user, itemId, itemName, category, qty, timeStr, dateOnly || new Date().toISOString().split('T')[0]]
        );
        res.json({ success: true, order: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/orders/process', async (req, res) => {
    const { orderId, action, issuerName, actor } = req.body;
    const adminFullName = (actor && actor.name) || issuerName || 'System Admin';
    try {
        let newStatus = 'UNDER PROCESS';
        if (action === 'APPROVE') newStatus = 'APPROVED';
        else if (action === 'ISSUE') newStatus = 'ISSUED';
        else if (action === 'REJECT') newStatus = 'REJECTED';

        const { order, updatedOrder } = await runInTransaction(async (client) => {
            const orderQuery = await client.query('SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]).catch(() =>
                client.query('SELECT * FROM orders WHERE order_id = $1', [orderId])
            );
            if (orderQuery.rows.length === 0) {
                return { notFound: true };
            }
            const ord = orderQuery.rows[0];

            if (action === 'ISSUE' && String(ord.status || '').toUpperCase() !== 'ISSUED') {
                const match = inventoryMatchClause(ord.item_id, ord.item_name, 2, 2);
                await client.query(`
                    UPDATE inventory
                    SET issued = COALESCE(issued, 0) + $1,
                        current = COALESCE(opening, 0) + COALESCE(received, 0) - (COALESCE(issued, 0) + $1)
                    WHERE ${match.where}
                `, [parseInt(ord.qty, 10) || 0, ...match.params]);
            }

            const result = await client.query(
                `UPDATE orders SET status = $1, issuer_name = $2 WHERE order_id = $3 RETURNING *;`,
                [newStatus, adminFullName, orderId]
            );
            return { order: ord, updatedOrder: result.rows[0] || {} };
        });

        if (order?.notFound) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        if (action === 'ISSUE') {
            const userQuery = await db.query('SELECT email FROM users WHERE LOWER(name) = LOWER($1)', [order.user_name]);
            if (userQuery.rows.length > 0 && userQuery.rows[0].email) {
                const rawMailText = `Hello ${order.user_name},\n\nYour Requisition Order has been ISSUED by ${adminFullName}.\n\nOrder Details:\nOrder ID: ${order.order_id}\nItem Name: ${order.item_name}\nCategory: ${order.category}\nQuantity: ${order.qty}\n\nThank you,\nStock Management System`;
                sendAutoEmail(userQuery.rows[0].email, 'Requisition Item Issued - Stock Inventory', appendAdminSignature(rawMailText, adminFullName)).catch(() => {});
            }
        }

        await logAuditAction({ name: adminFullName, email: actor && actor.email, role: actor && actor.role }, `ORDER_${action}`, `Order ${orderId} (${order.item_name}, Qty: ${order.qty}) -> ${newStatus}`);
        res.status(200).json({ success: true, order: updatedOrder });
    } catch (err) {
        console.error('Order Process Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/orders/issue-bulk', async (req, res) => {
    const { issuerName, actor } = req.body;
    const adminFullName = (actor && actor.name) || issuerName || 'System Admin';
    try {
        const { pendingOrders, userGroups } = await runInTransaction(async (client) => {
            const pendingQuery = await client.query("SELECT * FROM orders WHERE status = 'UNDER PROCESS' OR status = 'APPROVED'");
            const rows = pendingQuery.rows || [];
            const groups = {};

            for (const order of rows) {
                const uName = order.user_name || 'User';
                if (!groups[uName]) groups[uName] = [];
                groups[uName].push(order);

                const match = inventoryMatchClause(order.item_id, order.item_name, 2, 2);
                await client.query(`
                    UPDATE inventory
                    SET issued = COALESCE(issued, 0) + $1,
                        current = COALESCE(opening, 0) + COALESCE(received, 0) - (COALESCE(issued, 0) + $1)
                    WHERE ${match.where}
                `, [parseInt(order.qty, 10) || 0, ...match.params]);

                await client.query(`UPDATE orders SET status = 'ISSUED', issuer_name = $1 WHERE order_id = $2`, [adminFullName, order.order_id]);
            }

            return { pendingOrders: rows, userGroups: groups };
        });

        if (pendingOrders.length === 0) return res.json({ success: true, message: 'No pending orders found.' });

        for (const uName in userGroups) {
            const userOrders = userGroups[uName];
            const userQuery = await db.query('SELECT email FROM users WHERE LOWER(name) = LOWER($1)', [uName]);
            if (userQuery.rows.length > 0 && userQuery.rows[0].email) {
                let itemListText = '';
                userOrders.forEach((o, idx) => { itemListText += `${idx + 1}. Item: ${o.item_name} | Qty: ${o.qty} | Order ID: ${o.order_id}\n`; });
                const rawCombinedMailText = `Hello ${uName},\n\nYour Requisition Cart containing ${userOrders.length} items has been ISSUED by ${adminFullName}.\n\nIssued Items List:\n----------------------------------------\n${itemListText}----------------------------------------\n\nThank you,\nStock Management System`;
                sendAutoEmail(userQuery.rows[0].email, `Requisition Cart Issued (${userOrders.length} Items) - Stock Inventory`, appendAdminSignature(rawCombinedMailText, adminFullName)).catch(() => {});
            }
        }

        await logAuditAction({ name: adminFullName, email: actor && actor.email, role: actor && actor.role }, 'ORDER_BULK_ISSUE', `Issued ${pendingOrders.length} pending orders`);
        res.json({ success: true, message: `Successfully issued ${pendingOrders.length} orders and sent single combined emails!` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/courier/assign', async (req, res) => {
    const { id, userName, date, company, trackingNo, fromDetails, toDetails, photo, status, actor } = req.body;
    try {
        const savedPhotoPath = saveBase64Image(photo, 'courier', id);
        const result = await db.query(
            `INSERT INTO couriers (id, user_name, date, company, tracking_no, from_details, to_details, photo, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, photo = EXCLUDED.photo
             RETURNING *;`,
            [id, userName, date, company, trackingNo, fromDetails, toDetails, savedPhotoPath, status || 'DISPATCHED']
        );
        await logAuditAction(actor, 'COURIER_ASSIGN', `Courier ${id} assigned to ${userName} (${trackingNo})`);
        res.json({ success: true, courier: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/courier/receive', async (req, res) => {
    const { courierId, email, userName, company, trackingNo, date, fromDetails, toDetails, actor } = req.body;
    try {
        const result = await db.query('UPDATE couriers SET status = $1 WHERE id = $2 RETURNING *;', ['RECEIVED', courierId]);
        let targetEmail = email;
        if (!targetEmail) {
            const userQuery = await db.query('SELECT email FROM users WHERE LOWER(name) = LOWER($1)', [userName]);
            if (userQuery.rows.length > 0) targetEmail = userQuery.rows[0].email;
        }
        if (targetEmail) {
            const rawCourierDetailsMail = `Hello ${userName || 'User'},\n\nYour Courier Parcel has been marked as RECEIVED.\n\nCourier Company: ${company || 'N/A'}\nTracking Number: ${trackingNo || 'N/A'}\nDispatch Date: ${date || 'N/A'}\nFrom Details: ${fromDetails || 'N/A'}\nTo Details: ${toDetails || 'N/A'}\nStatus: RECEIVED\n\nThank you,\nStock Management System`;
            sendAutoEmail(targetEmail, 'Courier Received Confirmation - Stock Inventory', appendAdminSignature(rawCourierDetailsMail, actor && actor.name)).catch(() => {});
        }
        await logAuditAction(actor, 'COURIER_RECEIVE', `Courier ${courierId} marked RECEIVED`);
        res.json({ success: true, courier: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/courier/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM couriers WHERE id = $1', [req.params.id]);
        res.json({ success: true, message: 'Courier deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/outgoing/request', async (req, res) => {
    const { id, userName, fromDetails, toDetails, courierCompany, date } = req.body;
    try {
        const result = await db.query(
            `INSERT INTO outgoing_parcels (id, user_name, from_details, to_details, courier_company, date, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'PENDING TRACKING') RETURNING *;`,
            [id, userName, fromDetails, toDetails, courierCompany, date || new Date().toISOString().split('T')[0]]
        );
        res.json({ success: true, parcel: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/outgoing/update-tracking', async (req, res) => {
    const { id, trackingNo, courierCompany, actor } = req.body;
    try {
        const result = await db.query(
            `UPDATE outgoing_parcels SET tracking_no = $1, courier_company = COALESCE($2, courier_company), status = 'DISPATCHED' WHERE id = $3 RETURNING *;`,
            [trackingNo, courierCompany || null, id]
        );
        if (result.rows && result.rows.length > 0) {
            await logAuditAction(actor, 'OUTGOING_TRACKING', `Outgoing ${id} tracking set to ${trackingNo}`);
            res.json({ success: true, parcel: result.rows[0] });
        } else {
            res.status(404).json({ success: false, message: "Outgoing parcel request not found" });
        }
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/outgoing/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM outgoing_parcels WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// BILL TRACKING
app.post('/api/bills/add', async (req, res) => {
    const { id, recDate, vendor, handover, billNo, billDate, amount, remark, status, mode } = req.body;
    try {
        const result = await db.query(
            `INSERT INTO bill_tracking (id, rec_date, vendor, handover, bill_no, bill_date, amount, remark, status, mode)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *;`,
            [id || `BILL-${Math.floor(1000+Math.random()*9000)}`, recDate, vendor, handover, billNo, billDate, amount, remark, status, mode]
        );
        res.json({ success: true, bill: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/bills/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM bill_tracking WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/bills/status', async (req, res) => {
    const { id, billNo, status, actor } = req.body;
    const role = String((actor && actor.role) || '').toUpperCase();
    if (!['ADMIN', 'MASTER_ADMIN', 'NORMAL_ADMIN', 'SUB_ADMIN'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Only Admin or Normal Admin can change payment status' });
    }
    if (!status || (!billNo && !id)) return res.status(400).json({ success: false, message: 'billNo (or id) and status required' });
    try {
        let result;
        if (billNo) result = await db.query('UPDATE bill_tracking SET status = $1 WHERE LOWER(bill_no) = LOWER($2) RETURNING *;', [String(status), String(billNo).trim()]);
        if ((!result || !result.rows || result.rows.length === 0) && id) result = await db.query('UPDATE bill_tracking SET status = $1 WHERE id = $2 RETURNING *;', [String(status), String(id).trim()]);
        await logAuditAction(actor, 'BILL_STATUS', `Bill ${billNo || id} status -> ${status}`);
        res.json({ success: true, bill: (result && result.rows && result.rows[0]) || null });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

async function getVendorsList() {
    await db.query(`CREATE TABLE IF NOT EXISTS bill_vendors (id SERIAL PRIMARY KEY, name VARCHAR(150) UNIQUE NOT NULL)`);
    const r = await db.query('SELECT name FROM bill_vendors ORDER BY name ASC');
    return r.rows.map((x) => x.name);
}

app.get('/api/bills/vendors', async (req, res) => {
    try {
        const vendors = await getVendorsList();
        res.json({ success: true, vendors });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/vendors', async (req, res) => {
    try {
        const vendors = await getVendorsList();
        res.json({ success: true, vendors });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/vendors/add', async (req, res) => {
    const { name, actor } = req.body;
    const role = String((actor && actor.role) || '').toUpperCase();
    if (!['ADMIN', 'MASTER_ADMIN'].includes(role)) return res.status(403).json({ success: false, message: 'Only Master Admin can add vendors' });
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, message: 'Vendor name required' });
    try {
        const clean = String(name).trim();
        await db.query('CREATE TABLE IF NOT EXISTS bill_vendors (id SERIAL PRIMARY KEY, name VARCHAR(150) UNIQUE NOT NULL)');
        await db.query('INSERT INTO bill_vendors (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [clean]);
        await logAuditAction(actor, 'VENDOR_ADD', `Added vendor: ${clean}`);
        res.json({ success: true, vendor: clean });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/bills/update', async (req, res) => {
    const { id, billNo, vendor, actor } = req.body;
    if ((!billNo && !id) || !vendor) return res.status(400).json({ success: false, message: 'billNo (or id) and vendor required' });
    try {
        let result;
        if (billNo) result = await db.query('UPDATE bill_tracking SET vendor = $1 WHERE LOWER(bill_no) = LOWER($2) RETURNING *;', [String(vendor).trim(), String(billNo).trim()]);
        if ((!result || !result.rows || result.rows.length === 0) && id) result = await db.query('UPDATE bill_tracking SET vendor = $1 WHERE id = $2 RETURNING *;', [String(vendor).trim(), String(id).trim()]);
        await logAuditAction(actor, 'BILL_VENDOR_UPDATE', `Bill ${billNo || id} vendor -> ${vendor}`);
        res.json({ success: true, bill: (result && result.rows && result.rows[0]) || null });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// MATERIAL INWARD
app.post('/api/inward/add', async (req, res) => {
    const { id, gateNo, desc, qty, party, docNo, mode, receiver, photo, timestamp } = req.body;
    try {
        const savedPhotoPath = saveBase64Image(photo, 'inward', id);
        const result = await db.query(
            `INSERT INTO material_inward (id, gate_no, description, qty, party, doc_no, mode, receiver, photo, timestamp)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *;`,
            [id || `INW-${Math.floor(1000+Math.random()*9000)}`, gateNo, desc, qty, party, docNo, mode, receiver, savedPhotoPath, timestamp]
        );
        res.json({ success: true, inward: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/inward/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM material_inward WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GATE PASS (Inline photo in A4 HTML email, NO PDF attachment)
app.post('/api/gatepass/add', async (req, res) => {
    const {
        id, type, location, desc, qty, itemNo, requester,
        receiverMobile, receiverEmail, security, photo, approval,
        passNo, uniqueNo, items, timestamp
    } = req.body;
    try {
        const savedPhotoPath = saveBase64Image(photo, 'gatepass', id);

        const cleanRequester = String(requester || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
        const itemsJson = Array.isArray(items) && items.length > 0 ? JSON.stringify(items) : null;
        const finalDesc = (Array.isArray(items) && items.length > 0)
            ? items.map((it, i) => `${i + 1}. ${it.name} (Qty: ${it.qty})`).join(' | ')
            : (desc || '');
        const finalQty = (Array.isArray(items) && items.length > 0)
            ? String(items.reduce((s, it) => s + (parseFloat(it.qty) || 0), 0))
            : String(qty || '');

        let savedGp = null;
        let finalPassNo = passNo || uniqueNo || '';
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                if (!finalPassNo) {
                    finalPassNo = await generateNextGatePassNo(type);
                }
                const result = await db.query(
                    `INSERT INTO gate_pass (id, pass_no, type, location, description, qty, item_no, requester, receiver_mobile, receiver_email, security, photo, approval, items_json, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
                     RETURNING *;`,
                    [
                        id || `GP-${Math.floor(1000+Math.random()*9000)}`,
                        finalPassNo,
                        type,
                        location,
                        finalDesc,
                        finalQty,
                        itemNo,
                        cleanRequester,
                        receiverMobile,
                        receiverEmail || null,
                        security,
                        savedPhotoPath,
                        approval,
                        itemsJson
                    ]
                );
                savedGp = result.rows[0];
                break;
            } catch (insErr) {
                if (insErr && insErr.code === '23505' && !passNo && !uniqueNo && attempt < 2) {
                    finalPassNo = '';
                    continue;
                }
                throw insErr;
            }
        }

        const rawEmail = receiverEmail || req.body?.receiver_email || savedGp?.receiver_email || '';
        const targetEmail = String(rawEmail).trim();

        if (targetEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
            const photoRef = savedGp?.photo || savedPhotoPath || photo || '';
            const photoAtt = buildGatePassPhotoAttachment(photoRef, photo);

            const mailPayload = {
                passNo: finalPassNo,
                id: savedGp.id,
                type,
                location,
                desc: finalDesc,
                qty: finalQty,
                itemNo,
                requester: cleanRequester,
                receiverMobile,
                receiver_email: targetEmail,
                security,
                approval,
                items: Array.isArray(items) ? items : [],
                hasPhoto: Boolean(photoAtt),
                timestamp: savedGp.created_at || timestamp || new Date().toISOString(),
            };

            setImmediate(async () => {
                console.log('[GP MAIL] start:', {
                    id: savedGp.id,
                    targetEmail,
                    hasPhoto: Boolean(photoAtt),
                    hasMailerFn: typeof sendAutoEmail,
                });

                try {
                    const textFallback =
                        `Gate Pass Generated\nPass No: ${finalPassNo}\nType: ${type}\nTo Location: ${location}\n` +
                        `Goods: ${finalDesc}\nTotal Qty: ${finalQty}\nRequester: ${cleanRequester}\nReceiver: ${receiverMobile}`;

                    const htmlA4 = buildGatePassA4EmailHtml(mailPayload);
                    const attachments = photoAtt ? [photoAtt] : [];
                    const subject = `Gate Pass Generated - ${finalPassNo} (${type})`;

                    let info;
                    try {
                        info = await sendAutoEmail(targetEmail, subject, textFallback, htmlA4, attachments);
                    } catch (mailErr) {
                        if (!attachments.length) throw mailErr;
                        console.warn('[GP MAIL] retry without photo attachment:', mailErr?.message || mailErr);
                        info = await sendAutoEmail(targetEmail, subject, textFallback, htmlA4);
                    }

                    console.log('[GP MAIL] sent:', targetEmail, info?.messageId || info?.response || 'ok');
                } catch (err) {
                    console.error('[GP MAIL] failed:', err?.stack || err?.message || err);
                }
            });
        } else if (rawEmail) {
            console.warn('[GP MAIL] skipped invalid email:', rawEmail);
        }

        res.json({ success: true, gatePass: savedGp });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/gatepass/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM gate_pass WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/feature-access/update', async (req, res) => {
    const { userId, bill, inward, gate, actor } = req.body;
    try {
        const result = await db.query(
            `INSERT INTO feature_access (user_id, bill, inward, gate) VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id) DO UPDATE SET bill = EXCLUDED.bill, inward = EXCLUDED.inward, gate = EXCLUDED.gate RETURNING *;`,
            [userId, bill || false, inward || false, gate || false]
        );
        await logAuditAction(actor, 'FEATURE_ACCESS', `User ${userId} access updated`);
        res.json({ success: true, access: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/inventory/add', async (req, res) => {
    const { name, category, unit, opening } = req.body;
    try {
        const itemId = String(Math.floor(1000 + Math.random() * 9000));
        const result = await db.query(
            `INSERT INTO inventory (item_id, name, category, unit, opening, received, issued, current, last_date)
             VALUES ($1, $2, $3, $4, $5, 0, 0, $5, CURRENT_DATE) RETURNING *;`,
            [itemId, name, category, unit || 'pcs', opening || 0]
        );
        res.json({ success: true, item: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/inventory/update-opening', async (req, res) => {
    try {
        const itemId = req.body.itemId || req.body.item_id;
        const opening = req.body.opening !== undefined ? req.body.opening : req.body.qty;
        const parseOpening = parseInt(opening) || 0;

        const updateResult = await db.query(
            `UPDATE inventory SET opening = $1, current = $1 + COALESCE(received, 0) - COALESCE(issued, 0) WHERE item_id::text = $2::text RETURNING *;`,
            [parseOpening, String(itemId)]
        );
        if (!updateResult.rows || updateResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Item not found' });
        }
        return res.status(200).json({ success: true, item: updateResult.rows[0] });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/inventory/stock-in', async (req, res) => {
    try {
        const itemId = req.body.itemId || req.body.item_id;
        const qty = parseInt(req.body.qty || req.body.quantity || 0) || 0;
        const dateStr = req.body.dateStr || req.body.date || new Date().toISOString().split('T')[0];
        const receiverName = req.body.receiverName || req.body.name || 'Admin';

        const result = await runInTransaction(async (client) => {
            const updateResult = await client.query(
                `UPDATE inventory
                 SET received = COALESCE(received, 0) + $1,
                     current = COALESCE(opening, 0) + COALESCE(received, 0) + $1 - COALESCE(issued, 0),
                     last_date = $2
                 WHERE item_id::text = $3::text
                 RETURNING *;`,
                [qty, dateStr, String(itemId)]
            );
            if (!updateResult.rows || updateResult.rows.length === 0) {
                return null;
            }
            const timeStr = new Date().toLocaleTimeString();
            const logResult = await client.query(
                `INSERT INTO received_logs (item_id, receiver_name, qty, date_only, time_str) VALUES ($1, $2, $3, $4, $5) RETURNING *;`,
                [String(itemId), receiverName, qty, dateStr, timeStr]
            );
            return { item: updateResult.rows[0], log: logResult.rows[0] };
        });

        if (!result) {
            return res.status(404).json({ success: false, message: 'Item not found' });
        }
        return res.status(200).json({ success: true, item: result.item, log: result.log });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/inventory/delete/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM inventory WHERE item_id::text = $1::text', [String(req.params.id)]);
        res.json({ success: true, message: 'Item deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/orders/delete/:orderId', async (req, res) => {
    const { orderId } = req.params;
    try {
        const result = await runInTransaction(async (client) => {
            const orderRes = await client.query('SELECT order_id, item_id, item_name, qty, status FROM orders WHERE order_id = $1', [orderId]);
            if (!orderRes.rows || orderRes.rows.length === 0) return null;
            const order = orderRes.rows[0];
            await client.query('DELETE FROM orders WHERE order_id = $1', [orderId]);
            const wasIssued = String(order.status || '').toUpperCase() === 'ISSUED';
            const qty = Number(order.qty) || 0;
            if (wasIssued && qty > 0) {
                const match = inventoryMatchClause(order.item_id, order.item_name, 2, 2);
                await client.query(
                    `UPDATE inventory SET issued = GREATEST(0, COALESCE(issued, 0) - $1), current = COALESCE(opening, 0) + COALESCE(received, 0) - GREATEST(0, COALESCE(issued, 0) - $1) WHERE ${match.where}`,
                    [qty, ...match.params]
                );
            }
            return { restored: wasIssued };
        });

        if (!result) return res.status(404).json({ error: 'Order not found' });
        res.json({ success: true, message: 'Order deleted successfully', restored: result.restored });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// CSV EXPORT ROUTES
app.get('/api/reports/bills/export', async (req, res) => {
    try {
        const fromDate = String(req.query.from || '').trim();
        const toDate = String(req.query.to || '').trim();
        const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
        const result = await db.query('SELECT * FROM bill_tracking ORDER BY id DESC');
        const rows = (result.rows || []).filter((row) => {
            if (statusFilter && statusFilter !== 'ALL' && String(row.status || '').toUpperCase() !== statusFilter) return false;
            if (!fromDate && !toDate) return true;
            const rowISO = parseReportDateISO(row.rec_date || row.bill_date);
            if (!rowISO) return false;
            if (fromDate && rowISO < fromDate) return false;
            if (toDate && rowISO > toDate) return false;
            return true;
        });
        const headers = ['Rec. Date', 'Vendor', 'Handover', 'Bill No', 'Bill Date', 'Amount', 'Remark', 'Status', 'Mode'];
        const csvLines = [headers.map(csvCell).join(','), ...rows.map((b) => [b.rec_date, b.vendor, b.handover, b.bill_no, b.bill_date, b.amount, b.remark, b.status, b.mode].map(csvCell).join(','))];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="bill_tracking_report.csv"');
        res.send('\uFEFF' + csvLines.join('\r\n'));
    } catch (err) {
        res.status(500).send('Export failed: ' + err.message);
    }
});

app.get('/api/reports/material-inward/export', async (req, res) => {
    try {
        const fromDate = String(req.query.from || '').trim();
        const toDate = String(req.query.to || '').trim();
        const modeFilter = String(req.query.mode || 'ALL').trim().toUpperCase();
        const partyFilter = String(req.query.party || '').trim().toLowerCase();
        const result = await db.query('SELECT * FROM material_inward ORDER BY id DESC');
        const rows = (result.rows || []).filter((row) => {
            if (modeFilter && modeFilter !== 'ALL' && String(row.mode || '').toUpperCase() !== modeFilter) return false;
            if (partyFilter) {
                const hay = `${row.party || ''} ${row.receiver || ''} ${row.doc_no || ''} ${row.gate_no || ''}`.toLowerCase();
                if (!hay.includes(partyFilter)) return false;
            }
            if (!fromDate && !toDate) return true;
            const rowISO = parseReportDateISO(row.timestamp || row.created_at || row.date);
            if (!rowISO) return false;
            if (fromDate && rowISO < fromDate) return false;
            if (toDate && rowISO > toDate) return false;
            return true;
        });
        const headers = ['Gate No', 'Description', 'Qty', 'Party', 'Doc No', 'Mode', 'Receiver', 'Timestamp'];
        const csvLines = [headers.map(csvCell).join(','), ...rows.map((i) => [i.gate_no, i.description, i.qty, i.party, i.doc_no, i.mode, i.receiver, i.timestamp].map(csvCell).join(','))];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="material_inward_report.csv"');
        res.send('\uFEFF' + csvLines.join('\r\n'));
    } catch (err) {
        res.status(500).send('Export failed: ' + err.message);
    }
});

app.get('/api/reports/gate-pass/export', async (req, res) => {
    try {
        const fromDate = String(req.query.from || '').trim();
        const toDate = String(req.query.to || '').trim();
        const typeFilter = String(req.query.type || 'ALL').trim().toUpperCase();
        const searchFilter = String(req.query.search || '').trim().toLowerCase();
        const result = await db.query('SELECT * FROM gate_pass ORDER BY created_at DESC NULLS LAST, id DESC');
        const rows = (result.rows || []).filter((row) => {
            if (typeFilter && typeFilter !== 'ALL' && String(row.type || '').toUpperCase() !== typeFilter) return false;
            if (searchFilter) {
                const hay = `${row.id || ''} ${row.pass_no || ''} ${row.location || ''} ${row.description || ''} ${row.item_no || ''} ${row.requester || ''} ${row.receiver_mobile || ''} ${row.receiver_email || ''} ${row.security || ''} ${row.approval || ''}`.toLowerCase();
                if (!hay.includes(searchFilter)) return false;
            }
            if (!fromDate && !toDate) return true;
            const rowISO = parseReportDateISO(row.created_at || row.timestamp || row.date);
            if (!rowISO) return false;
            if (fromDate && rowISO < fromDate) return false;
            if (toDate && rowISO > toDate) return false;
            return true;
        });
        const headers = ['Pass No', 'Type', 'Location', 'Description', 'Qty', 'Item No', 'Requester', 'Receiver & Mobile', 'Receiver Email', 'Security', 'Approval', 'Timestamp'];
        const csvLines = [headers.map(csvCell).join(','), ...rows.map((g) => [g.pass_no || g.id, g.type, g.location, g.description, g.qty, g.item_no, g.requester, g.receiver_mobile, g.receiver_email || '', g.security, g.approval, g.created_at || g.timestamp || ''].map(csvCell).join(','))];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="gate_pass_report.csv"');
        res.send('\uFEFF' + csvLines.join('\r\n'));
    } catch (err) {
        res.status(500).send('Export failed: ' + err.message);
    }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});