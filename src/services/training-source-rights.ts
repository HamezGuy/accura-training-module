import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import type {TrainingAuthoringRequest} from '@accura-trial/shared-types/training-governance';
import {trainingEvidenceHash} from './audit.service';
import {isText,problem,type ProgramScope,programScope} from './training-program';

export type SourcePurpose='host'|'adapt'|'translate'|'redistribute'|'model';
export interface SourceRights {
  fileId:string;sha256:string;provider:string;version:string;locale:string;license:string;attribution:string;
  accessibility:string;purposes:SourcePurpose[];expiresAt:string|null;withdrawn:boolean;models:string[];
}
export interface AuthorizedSource extends SourceRights {
  scope:ProgramScope;studyId:number;siteId?:number; text:string;objectives:string[];
}
export interface SourceRightsStore {load(scope:ProgramScope,source:TrainingAuthoringRequest['source']):Promise<AuthorizedSource[]>}
export interface ModelIdentity {provider:string; model:string}
export interface TrainingAuthoringEvidence extends ModelIdentity {
  schemaVersion:'training-authoring-evidence/1';templateVersion:string;requestHash:string;outputHash:string;
  scope:ProgramScope;locale:string;objective:string;sources:SourceRights[];
  correctedFrom?:{draftId:string;requestHash:string;outputHash:string};
}
export const sourceSha=(text:string)=>createHash('sha256').update(text,'utf8').digest('hex');
const unavailable=()=>problem(409,'TRAINING_RIGHTS_UNAVAILABLE','The exact content rights or accessible source are unavailable');
export class FileSourceRightsStore implements SourceRightsStore{
  constructor(private path:()=>string|undefined){}
  async load(scope:ProgramScope,source:TrainingAuthoringRequest['source']):Promise<AuthorizedSource[]>{
    const path=this.path();if(!path)throw unavailable();
    let entries:AuthorizedSource[];
    try{
      const f=await open(path,'r');
      try{
        const stat=await f.stat();if(!stat.isFile()||stat.size>4194304)throw unavailable();
        const bytes=Buffer.alloc(stat.size+1);let offset=0;
        while(offset<bytes.length){const {bytesRead}=await f.read(bytes,offset,bytes.length-offset,null);if(!bytesRead)break;offset+=bytesRead;}
        if(offset!==stat.size)throw unavailable();
        entries=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
      }finally{await f.close();}
    }catch{throw unavailable();}
    if(!Array.isArray(entries))throw unavailable();
    return source.originals.map(pin=>{
      const matches=entries.filter(e=>e&&e.fileId===pin.fileId&&e.sha256===pin.sha256&&e.scope&&
        trainingEvidenceHash(programScope(e.scope))===trainingEvidenceHash(programScope(scope))&&e.studyId===source.scope.studyId&&e.siteId===source.scope.siteId);
      if(matches.length!==1)throw unavailable();return matches[0];
    });
  }
}
export function authorizeSources(sources:AuthorizedSource[],scope:ProgramScope,request:Pick<TrainingAuthoringRequest,'locale'|'source'|'objective'>,
  identity:ModelIdentity,purpose:'generate'|'publish'|'learn',now=Date.now()):SourceRights[]{
  if(sources.length!==request.source.originals.length)throw unavailable();
  return request.source.originals.map(pin=>{
    const matches=sources.filter(s=>s.fileId===pin.fileId&&s.sha256===pin.sha256);
    const s=matches[0];
    if(matches.length!==1||!s.scope||trainingEvidenceHash(programScope(scope))!==trainingEvidenceHash(programScope(s.scope))||
      s.studyId!==request.source.scope.studyId||s.siteId!==request.source.scope.siteId||s.withdrawn!==false||
      ![s.provider,s.license,s.version,s.locale,s.attribution,s.accessibility].every(v=>isText(v,2000))||
      !Array.isArray(s.purposes)||!s.purposes.includes('host')||!s.purposes.includes('adapt')||s.locale!==request.locale&&!s.purposes.includes('translate')||
      !Array.isArray(s.models)||!s.models.every(v=>isText(v,255))||typeof s.text!=='string'||!s.text.trim()||Buffer.byteLength(s.text)>131072||
      sourceSha(s.text)!==pin.sha256||s.expiresAt!==null&&(!isText(s.expiresAt,40)||!Number.isFinite(Date.parse(s.expiresAt))||Date.parse(s.expiresAt)<=now))throw unavailable();
    if(purpose==='generate'&&(!s.purposes.includes('model')||!s.models.includes(identity.provider+'/'+identity.model)||
      !Array.isArray(s.objectives)||!s.objectives.includes(request.objective)))throw unavailable();
    return {fileId:s.fileId,sha256:s.sha256,provider:s.provider,version:s.version,locale:s.locale,license:s.license,attribution:s.attribution,
      accessibility:s.accessibility,purposes:s.purposes,expiresAt:s.expiresAt,withdrawn:s.withdrawn,models:s.models};
  });
}
