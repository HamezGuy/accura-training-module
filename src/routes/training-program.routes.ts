import {Router} from 'express';
import type {RequestHandler} from 'express';
import {authMiddleware,type AuthRequest} from '../middleware/auth.middleware';
import {asyncHandler} from '../middleware/errorHandler.middleware';
import {exactPositiveId} from '../middleware/validation.middleware';
import {trainingEvidenceHash} from '../services/audit.service';
import {programPolicy,programScope,scopeDigest,principalOf,IntrospectedProgramIdentity,postgresPeople,problem,type ProgramIdentityProvider,type ProgramPersonStore,type ProgramPolicy,type ProgramPrincipal} from '../services/training-program';
import {postgresCurriculum,type ProgramCurriculum} from '../services/training-program-curriculum';
import {HttpExternalCreditSource,observeCredit,statusFeed,type ExternalCreditSource} from '../services/training-program-credits';

import {HostMemberReader,readProgress,recordLearning,type ProgramMemberReader} from '../services/training-program-learning';
export interface ProgramRuntime {
  policy:ProgramPolicy;identity:ProgramIdentityProvider;people:ProgramPersonStore;curriculum:ProgramCurriculum;credits:ExternalCreditSource;members:ProgramMemberReader;
}
export function productionProgram(policy=programPolicy()):ProgramRuntime{
  return {policy,people:postgresPeople,curriculum:postgresCurriculum,members:new HostMemberReader(()=>process.env.TRAINING_HOST_CLIENT_BASIC),
    identity:new IntrospectedProgramIdentity(policy,()=>process.env.TRAINING_HOST_CLIENT_BASIC),
    credits:new HttpExternalCreditSource(()=>process.env.TRAINING_CREDIT_SOURCE_TOKEN)};
}
interface ProgramRequest extends AuthRequest {programPrincipal?:ProgramPrincipal}
const self=(r:ProgramRequest)=>r.programPrincipal!;
const ownCourses=/^\/(?:courses\/[1-9]\d*\/content|my-records|my-record-history)\/?$/;
const ownAttempts=/^\/(?:start|submit-quiz)\/[1-9]\d*\/?$/;
export function programAuthentication(runtime:ProgramRuntime):RequestHandler{
  if(runtime.policy.mode==='edc'){
    if(!runtime.policy.courses.length)return authMiddleware;
    return (req:AuthRequest,res,next)=>authMiddleware(req,res,error=>{
      if(error||!req.user||!req.trainingAuthority){next(error);return;}
      const user=req.user;
      const portableAccess=async(tx:import('../config/database').TransactionClient,id:number,kind?:'quiz'|'view')=>{
        const principal:ProgramPrincipal={schemaVersion:'training-program-principal/1',...programScope(runtime.policy),subject:String(user.userId),
          learnerId:user.userId,personId:scopeDigest(runtime.policy)+':'+user.userId,role:user.role,policyVersion:runtime.policy.policyVersion,observedAt:new Date().toISOString()};
        await runtime.curriculum.requireCourse(tx,runtime.policy,principal,id,kind);
      };
      Object.defineProperty(req,'trainingAuthority',{configurable:true,value:Object.freeze({...req.trainingAuthority,portableAccess})});
      next();
    });
  }
  return asyncHandler<ProgramRequest>(async(req,res,next)=>{
    const path=req.path;
    const learning=/^\/program\/courses\/[1-9]\d*\/(progress|acknowledge|observe)$/.exec(path)?.[1];
    if(!(req.method==='GET'&&(ownCourses.test(path)||learning==='progress'||['/program/self','/program/curriculum','/program/status-events'].includes(path))
      ||req.method==='POST'&&(ownAttempts.test(path)||learning||path==='/program/credits/observe'))){
      res.status(404).json({success:false,message:'Route unavailable in this program'});return;
    }
    const bearer=/^Bearer ([^\s]+)$/i.exec(req.get('authorization')??'')?.[1];
    if(!bearer)throw problem(401,'TRAINING_UNAUTHENTICATED','Training authentication required');
    const controller=new AbortController();
    const abort=()=>{if(!res.writableEnded)controller.abort();};
    req.once('aborted',abort);res.once('close',abort);
    res.once('finish',()=>{req.removeListener('aborted',abort);res.removeListener('close',abort);});
    const identity=await runtime.identity.observe(bearer,controller.signal);
    const principal=await principalOf(runtime.policy,identity,runtime.people);
    req.programPrincipal=principal;req.user={userId:principal.learnerId,username:identity.subject,role:identity.role};
    const scopeFingerprint='sha256:'+trainingEvidenceHash({personId:principal.personId,scope:runtime.policy.programId,role:identity.role,policy:runtime.policy.policyVersion});
    // The external identity never enters a native EDC directory, signature or duty operation.
    Object.defineProperty(req,'trainingAuthority',{value:{actorUserId:principal.learnerId,accessToken:'',signal:controller.signal,
      programLearner:{
        scopeFingerprint,
        async recheck(){const current=await runtime.identity.observe(bearer,controller.signal);
          if(current.subject!==identity.subject||current.role!==identity.role)throw problem(403,'TRAINING_PROGRAM_CHANGED','Program grant changed');},
        requireCourse:(tx:import('../config/database').TransactionClient,id:number,kind?:'quiz'|'view')=>runtime.curriculum.requireCourse(tx,runtime.policy,principal,id,kind),
      }}});
    next();
  });
}
export function programRoutes(runtime:ProgramRuntime){
  const router=Router();
  router.use(asyncHandler<ProgramRequest>(async(req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    if(!req.programPrincipal){
      if(runtime.policy.mode!=='edc'||!req.user)throw problem(403,'TRAINING_PROGRAM_REFUSED','Verified program identity required');
      req.programPrincipal=await principalOf(runtime.policy,{subject:String(req.user.userId),role:req.user.role},runtime.people,req.user.userId);
    }
    next();
  }));
  router.get('/self',asyncHandler<ProgramRequest>(async(req,res)=>{res.json({success:true,data:self(req)});}));
  router.get('/curriculum',asyncHandler<ProgramRequest>(async(req,res)=>{res.json({success:true,data:await runtime.curriculum.read(runtime.policy,self(req))});}));
  router.get('/status-events',asyncHandler<ProgramRequest>(async(req,res)=>{res.json({success:true,data:await statusFeed(self(req),req.query.after)});}));
  router.post('/credits/observe',asyncHandler<ProgramRequest>(async(req,res)=>{
    const actor=self(req),context=req.trainingAuthority!;
    const recheck=async()=>{
      if(context.programLearner)await context.programLearner.recheck();
      else if(await runtime.members.role(runtime.policy,actor.subject,actor.learnerId,context)!==actor.role)throw problem(403,'TRAINING_MEMBER_CHANGED','Credit reviewer grant changed');
    };
    res.json({success:true,data:await observeCredit(runtime.policy,actor,req.body,runtime.credits,recheck)});
  }));
  router.get('/courses/:id/progress',asyncHandler<ProgramRequest>(async(req,res)=>{
    res.json({success:true,data:await readProgress(runtime.policy,self(req),exactPositiveId(req.params.id,'course ID')!,runtime.curriculum)});
  }));
  for(const kind of ['progress','acknowledge','observe'] as const)router.post('/courses/:id/'+kind,asyncHandler<ProgramRequest>(async(req,res)=>{
    res.json({success:true,data:await recordLearning(runtime.policy,self(req),exactPositiveId(req.params.id,'course ID')!,kind,req.body,runtime.curriculum,runtime.members,req.trainingAuthority!)});
  }));
  return router;
}
