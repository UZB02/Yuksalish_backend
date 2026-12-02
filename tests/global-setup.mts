import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

// Barcha test fayllari uchun bitta xotiradagi MongoDB (bitta tugunli replica set: tranzaksiyalar ishlashi uchun)
export default async function setup(project: TestProject) {
  const mongod = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  project.provide('mongoUri', mongod.getUri());
  return async () => {
    await mongod.stop();
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}
