export function needsThirdReview(reports: {state:string; report:string}[]): boolean {
  if (reports.length!==2 || reports.some(r=>r.state!=="done")) return false;
  const choices=reports.map(r=>r.report.match(/推奨\s*[＝=:：]\s*(やる|観測待ち|凍結|完了)/)?.[1]);
  return choices.some(choice=>!choice) || choices[0]!==choices[1];
}
