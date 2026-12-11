/**
 * Memory of this process for the progress logs, in MB. rss is everything; heapUsed and
 * heapTotal are V8's JS heap; external and arrayBuffers are memory V8 knows of outside the
 * heap. What rss has beyond heapTotal + external is native memory V8 does not see (SQLite's
 * page cache and prepared statements, the allocator keeping freed memory).
 */
export function memoryMb(): {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  arrayBuffersMb: number;
} {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1048576);
  return {
    rssMb: mb(m.rss),
    heapUsedMb: mb(m.heapUsed),
    heapTotalMb: mb(m.heapTotal),
    externalMb: mb(m.external),
    arrayBuffersMb: mb(m.arrayBuffers),
  };
}
