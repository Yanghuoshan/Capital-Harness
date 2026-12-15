import { parentPort, workerData } from 'node:worker_threads'
import { Book } from '../src/book.ts'
import { reserve } from '../src/gateway.ts'
const { path, id, version } = workerData
const book = new Book(path)
parentPort!.postMessage('ready')
parentPort!.once('message', () => {
  try {
    reserve(book, id, 'review', version)
    parentPort!.postMessage('ok')
  } catch (error) {
    parentPort!.postMessage((error as Error).message)
  } finally {
    book.close()
  }
})
