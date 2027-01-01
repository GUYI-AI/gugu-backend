// The smallest service of an extension: tells whether it was given its key, never what it is.
import { createServer } from 'node:http'

createServer((req, res) => res.end(process.env.SAMPLE_KEY?.length === 64 ? 'Sample extension service' : 'no key')).listen(8798, '0.0.0.0')
