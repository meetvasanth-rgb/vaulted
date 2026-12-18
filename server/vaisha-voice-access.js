'use strict';
const crypto = require('node:crypto');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VOICE_ACCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS vaisha_voice_invites (
  invite_id uuid PRIMARY KEY,
  code_hash char(64) NOT NULL UNIQUE,
  target_account_id char(64) REFERENCES accounts(account_id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  redeemed_by char(64) REFERENCES accounts(account_id) ON DELETE CASCADE,
  redeemed_at bigint,
  revoked_at bigint
);
CREATE TABLE IF NOT EXISTS vaisha_voice_grants (
  account_id char(64) PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
  invite_id uuid NOT NULL REFERENCES vaisha_voice_invites(invite_id) ON DELETE CASCADE,
  granted_at bigint NOT NULL,
  revoked_at bigint
);
CREATE INDEX IF NOT EXISTS vaisha_voice_grant_invite_idx ON vaisha_voice_grants(invite_id);
`;
function codeHash(code) {
  if (typeof code !== 'string' || code.length > 64) return null;
  // Preserve the hash identity of old VAISHA codes after the displayed brand changes.
  const canonical = code.trim().toUpperCase().replace(/[\s-]+/g, '').replace(/^NEXA/, 'VAISHA');
  if (!/^VAISHA[A-HJ-NP-Z2-9]{16}$/.test(canonical)) return null;
  return crypto.createHash('sha256').update('vaultlix-vaisha-voice\0' + canonical).digest('hex');
}
class VoiceAccessStore {
  constructor(getPool, now = Date.now) { this.getPool=getPool; this.now=now; }
  pool() { const pool=this.getPool(); if (!pool) throw new Error('voice-access-unavailable'); return pool; }
  async hasAccess(accountId) {
    const result=await this.pool().query(`SELECT 1 FROM vaisha_voice_grants g
      JOIN vaisha_voice_invites i ON i.invite_id=g.invite_id
      WHERE g.account_id=$1 AND g.revoked_at IS NULL AND i.revoked_at IS NULL`,[accountId]);
    return result.rows.length > 0;
  }
  async create({ targetAccountId=null, expiryHours=168 } = {}) {
    const code='NEXA-'+Array.from(crypto.randomBytes(16),b=>ALPHABET[b & 31]).join('').match(/.{4}/g).join('-');
    const id=crypto.randomUUID(), createdAt=this.now(), expiresAt=createdAt+expiryHours*3600000;
    await this.pool().query(`INSERT INTO vaisha_voice_invites
      (invite_id,code_hash,target_account_id,created_at,expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [id,codeHash(code),targetAccountId,createdAt,expiresAt]);
    return {id,code,createdAt,expiresAt};
  }
  async redeem(accountId, hash) {
    const client=await this.pool().connect();
    try {
      await client.query('BEGIN');
      const now=this.now();
      // The conditional UPDATE takes a row lock: concurrent redemption on
      // another replica cannot grant this same invitation to a second account.
      const result=await client.query(`UPDATE vaisha_voice_invites SET redeemed_by=$1,redeemed_at=$3
        WHERE code_hash=$2 AND redeemed_by IS NULL AND revoked_at IS NULL AND expires_at>$3
        AND (target_account_id IS NULL OR target_account_id=$1) RETURNING invite_id`,[accountId,hash,now]);
      if (!result.rows.length) {
        // Safe retry after a lost HTTP response, without reusing a revoked code.
        const retry=await client.query(`SELECT 1 FROM vaisha_voice_invites i
          JOIN vaisha_voice_grants g ON g.invite_id=i.invite_id AND g.account_id=$1
          WHERE i.code_hash=$2 AND i.redeemed_by=$1 AND i.revoked_at IS NULL AND g.revoked_at IS NULL`,[accountId,hash]);
        await client.query('COMMIT');
        return retry.rows.length > 0;
      }
      await client.query(`INSERT INTO vaisha_voice_grants (account_id,invite_id,granted_at,revoked_at)
        VALUES ($1,$2,$3,NULL) ON CONFLICT (account_id) DO UPDATE
        SET invite_id=EXCLUDED.invite_id,granted_at=EXCLUDED.granted_at,revoked_at=NULL`,
        [accountId,result.rows[0].invite_id,now]);
      await client.query('COMMIT');
      return true;
    } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
    finally { client.release(); }
  }
  async list() {
    const result=await this.pool().query(`SELECT i.invite_id AS id,i.created_at,i.expires_at,i.redeemed_at,i.revoked_at,
      a.private_number, g.account_id AS active_account_id
      FROM vaisha_voice_invites i LEFT JOIN accounts a ON a.account_id=COALESCE(i.redeemed_by,i.target_account_id)
      LEFT JOIN vaisha_voice_grants g ON g.invite_id=i.invite_id AND g.revoked_at IS NULL
      ORDER BY (g.account_id IS NOT NULL) DESC,i.created_at DESC LIMIT 100`);
    return result.rows.map(r=>({id:r.id,createdAt:Number(r.created_at),expiresAt:Number(r.expires_at),
      privateNumber:r.private_number?.trim() || null,
      status:r.revoked_at?'revoked':r.active_account_id?'enabled':r.redeemed_at?'used':Number(r.expires_at)<=this.now()?'expired':'unused'}));
  }
  async revoke(id) {
    const client=await this.pool().connect();
    try {
      await client.query('BEGIN');
      const result=await client.query('UPDATE vaisha_voice_invites SET revoked_at=COALESCE(revoked_at,$2) WHERE invite_id=$1 RETURNING invite_id',[id,this.now()]);
      if (result.rows.length) await client.query('UPDATE vaisha_voice_grants SET revoked_at=COALESCE(revoked_at,$2) WHERE invite_id=$1',[id,this.now()]);
      await client.query('COMMIT');return result.rows.length>0;
    } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;}
    finally {client.release();}
  }
}
function reply(res,status,body) {res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
function createVoiceAccessHandler({ store, authenticate, rateLimited, findAccount, configured=()=>true }) {
  return async function handle({path,method,data,res,ip,admin=false}) {
    try {
      if (admin) {
        if (path==='/api/admin/vaisha-voice/invites' && method==='GET') return reply(res,200,{invites:await store.list()});
        if (method!=='POST') return reply(res,405,{error:'Use POST.'});
        if (await rateLimited('admin-vaisha-voice',60,3600000)) return reply(res,429,{error:'Too many invitation changes. Try again later.'});
        if (path==='/api/admin/vaisha-voice/revoke') {
          if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data?.id || '')) return reply(res,400,{error:'Choose a voice invitation.'});
          const revoked=await store.revoke(data.id);
          return reply(res,revoked?200:404,revoked?{ok:true}:{error:'Voice invitation not found.'});
        }
        if (path!=='/api/admin/vaisha-voice/invites') return reply(res,404,{error:'Not found.'});
        const privateNumber=String(data?.privateNumber || '').replace(/[\s-]/g,'');
        let targetAccountId=null;
        if (privateNumber) {
          if (!/^[2-9][0-9]{5,9}$/.test(privateNumber)) return reply(res,400,{error:'Enter a valid Vaultlix number.'});
          const account=findAccount(privateNumber);
          if (!account) return reply(res,404,{error:'Vaultlix account not found.'});
          targetAccountId=account.accountId;
        }
        const expiryHours=data?.expiryHours ?? 168;
        if (!Number.isInteger(expiryHours) || expiryHours<1 || expiryHours>24*30) return reply(res,400,{error:'Choose an expiry between 1 and 720 hours.'});
        return reply(res,201,await store.create({targetAccountId,expiryHours}));
      }
      if (method!=='POST') return reply(res,405,{error:'Use POST.'});
      if (!/^[a-f0-9]{64}$/.test(data?.accountId || '') || !authenticate(data.accountId,data.sessionToken)) return reply(res,401,{error:'Sign in to use Nexa voice.'});
      if (path==='/api/vaisha/voice/access') return reply(res,200,{allowed:await store.hasAccess(data.accountId),configured:configured()});
      if (path!=='/api/vaisha/voice/redeem') return reply(res,404,{error:'Not found.'});
      if (await rateLimited(`vaisha-voice-redeem:${data.accountId}`,8,3600000) || await rateLimited(`vaisha-voice-redeem-ip:${ip}`,24,3600000)) return reply(res,429,{error:'Too many code attempts. Please try again later.'});
      const hash=codeHash(data.code);
      if (!hash || !await store.redeem(data.accountId,hash)) return reply(res,400,{error:'This code is invalid, expired, or already used.'});
      return reply(res,200,{ok:true,allowed:true});
    } catch (_) {return reply(res,503,{error:'Voice access is temporarily unavailable. Please try again later.'});}
  };
}
module.exports={VOICE_ACCESS_SCHEMA,VoiceAccessStore,createVoiceAccessHandler,codeHash};
