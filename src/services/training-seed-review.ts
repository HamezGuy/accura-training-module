import type {TrainingCourse} from '../types/training.types';
const unreviewedSeedCodes=new Set(['GCP-101','CFR11-101','LOGIN-NAV','E-SIGN']);
export function unreviewedRegulatedSeed(course:Pick<TrainingCourse,'courseCode'|'materialScope'|'portableReleaseHash'>,production=process.env.NODE_ENV==='production'){
 return production&&unreviewedSeedCodes.has(course.courseCode)&&!course.materialScope&&!course.portableReleaseHash;
}
