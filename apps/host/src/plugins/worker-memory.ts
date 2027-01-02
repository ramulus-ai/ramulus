// Linux getrusage can retain the Host's pre-exec high-water mark. When it
// already exceeds the budget at startup, use the current image's VmHWM.
// The trusted launcher opens only its own status before dropping fs.read.
// The descriptor never reaches a guest and is closed with the worker.
export const workerMemoryArgs = () => (process.platform === "linux" ? ["--allow-fs-read=/proc/self/status"] : []);

export const workerMemory = String.raw`
const limitKiB=ceiling*1024;
const statusFd=process.platform==="linux" && process.resourceUsage().maxRSS>limitKiB
  ? fs.openSync("/proc/self/status","r") : undefined;
const statusBuffer=statusFd===undefined?undefined:Buffer.alloc(4096);
function checkMemory(){
  let peak;
  if(statusFd===undefined)peak=process.resourceUsage().maxRSS;
  else {
    const size=fs.readSync(statusFd,statusBuffer,0,statusBuffer.length,0);
    peak=Number(/^VmHWM:\s+(\d+) kB$/m.exec(statusBuffer.toString("ascii",0,size))?.[1]);
  }
  if(!Number.isFinite(peak)||peak<=0||peak>limitKiB)process.exit(10);
}
checkMemory();
`;
