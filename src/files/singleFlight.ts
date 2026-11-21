export class SingleFlight {
    private inflight = new Map<string, Promise<unknown>>()

    run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const running = this.inflight.get(key)
        if (running) return running as Promise<T>
        const promise = task().finally(() => this.inflight.delete(key))
        this.inflight.set(key, promise)
        return promise
    }
}
