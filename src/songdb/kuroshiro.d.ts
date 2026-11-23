// The parts of kuroshiro (CommonJS, untyped) the romanizer uses.
declare module 'kuroshiro' {
    class Kuroshiro {
        static Util: { hasJapanese(text: string): boolean }
        init(analyzer: unknown): Promise<void>
        convert(text: string, options: { to: 'romaji'; romajiSystem: 'passport'; mode: 'spaced' }): Promise<string>
    }
    const module: { default: typeof Kuroshiro } & typeof Kuroshiro
    export default module
}

declare module 'kuroshiro-analyzer-kuromoji' {
    const KuromojiAnalyzer: new () => object
    export default KuromojiAnalyzer
}
