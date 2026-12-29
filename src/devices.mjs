// Tobs one-time offers + hashed per-device credentials, adapted to the CrewBot ledger.
// No Bot Network service, account, internet connection or additional dependency required.
import {DatabaseSync} from 'node:sqlite';
import {hostname} from 'node:os';
import {createDevicePairing} from './tobs-pairing.mjs';

const refuse=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
export function openDevices(dbPath,now=Date.now){
  const db=new DatabaseSync(dbPath,{timeout:5000});
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_pairing_host(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), host_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paired_devices(
      device_id TEXT PRIMARY KEY, name TEXT NOT NULL, secret_hash TEXT NOT NULL, public_key TEXT,
      paired_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, human_id TEXT NOT NULL,
      feed_read_at TEXT, relay_origin TEXT, relay_v3 INTEGER NOT NULL DEFAULT 0, enrollment TEXT
    );
    CREATE TABLE IF NOT EXISTS host_relationships(relationship_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relationship_device_grants(
      device_id TEXT PRIMARY KEY REFERENCES paired_devices(device_id),
      relationship_id TEXT NOT NULL REFERENCES host_relationships(relationship_id)
    );
  `);
  const pairing=createDevicePairing({hostName:hostname(),now,database:{
    read:fn=>fn(db),
    transaction(fn){
      db.exec('BEGIN IMMEDIATE');
      try{const result=fn(db);db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}
    }
  }});
  return {
    manage(input){
      if(!input)return {devices:pairing.list().filter(d=>!d.revokedAt)};
      if(input.confirmed!==true)refuse('请确认设备操作');
      switch(input.action){
        case 'offer': pairing.clearOffers();return pairing.createOffer();
        case 'cancel': pairing.clearOffers();return {cancelled:true};
        case 'revoke':
          if(typeof input.id!=='string'||!/^[A-Za-z0-9_-]{22}$/.test(input.id))refuse('设备编号无效');
          return pairing.revoke(input.id);
        default: refuse('不支持此操作');
      }
    },
    redeem({offer,name}){
      if(typeof offer!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(offer)||
          typeof name!=='string'||!name.trim()||name.length>60)refuse('请填写一次性配对码和设备名称');
      const result=pairing.redeem({offer,name});
      if(!result.ok)refuse('配对码无效、已用或过期，请在主机重新生成。',403);
      return {device:result.device,credential:result.credential};
    },
    admit(auth,stream){
      if(typeof auth!=='string'||!auth.startsWith('Bearer ')||auth.length>160)return false;
      const grant=pairing.admit('Device '+auth.slice(7));
      if(!grant.ok)return false;
      const release=pairing.attachStream(grant.device.id,()=>stream.destroy());
      stream.once('close',release);
      return true;
    },
    close(){pairing.clearOffers();pairing.closeStreams();db.close();}
  };
}
