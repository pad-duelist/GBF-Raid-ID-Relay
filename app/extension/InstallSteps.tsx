// 拡張機能のインストール手順（/extension とトップページで共通）

// public/downloads に置いた配布用zip（scripts/pack-extension.py で作成）
export const EXTENSION_ZIP_PATH = "/downloads/gbf-raid-id-relay-extension.zip";

export const INSTALL_STEPS: { title: string; body: React.ReactNode }[] = [
  {
    title: "zipをダウンロードして解凍する",
    body: (
      <>
        ダウンロードボタンからzipを保存し、解凍します。解凍してできた
        <code className="mx-1 rounded bg-gray-800 px-1">gbf-raid-id-relay-extension</code>
        フォルダは、削除しない場所に置いてください。
      </>
    ),
  },
  {
    title: "Chromeの拡張機能ページを開く",
    body: (
      <>
        アドレスバーに
        <code className="mx-1 rounded bg-gray-800 px-1">chrome://extensions</code>
        と入力して開き、右上の「デベロッパー モード」をオンにします。
      </>
    ),
  },
  {
    title: "解凍したフォルダを読み込む",
    body: (
      <>
        「パッケージ化されていない拡張機能を読み込む」を押し、解凍したフォルダを選びます。
      </>
    ),
  },
];

type Props = {
  extraSteps?: { title: string; body: React.ReactNode }[];
};

export default function InstallSteps({ extraSteps = [] }: Props) {
  const steps = [...INSTALL_STEPS, ...extraSteps];
  return (
    <ol className="space-y-3">
      {steps.map((s, i) => (
        <li
          key={s.title}
          className="rounded border border-gray-600 bg-gray-900 px-3 py-2 text-sm"
        >
          <div className="font-semibold text-gray-100">
            {i + 1}. {s.title}
          </div>
          <div className="mt-1 text-xs leading-relaxed text-gray-300">{s.body}</div>
        </li>
      ))}
    </ol>
  );
}
