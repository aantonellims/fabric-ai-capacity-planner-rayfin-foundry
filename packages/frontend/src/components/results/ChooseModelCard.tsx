import { DisclaimerNote } from '@/components/Disclaimer';
import { Card } from '@/components/ui';

const READS: { step: string; what: string }[] = [
  { step: 'The semantic model', what: 'You choose it from the models this app may read.' },
  {
    step: 'The capacity',
    what: 'The capacity the model runs on and how busy it has been over the last two weeks, read from FUAM (or from the Capacity Metrics app, if you choose it).',
  },
  { step: 'The usage', what: 'How many people will ask, and how often. You tell the app: nobody can know it for you.' },
  {
    step: 'The cost of a query',
    what: 'What a query costs on the model: read from its history, measured with test queries, or typed by you. The data agent’s own cost is counted only if you ask for it.',
  },
];

/**
 * What the right-hand side says before anything is chosen: no forecast, because there is nothing of the admin's behind
 * one, and what each of the four steps will read. It shows no size, percentage, score or chart, which would be invented.
 */
export function ChooseModelCard() {
  return (
    <Card title="Choose a semantic model to start" description="The forecast appears here once it rests on your own data.">
      <div className="flex flex-col gap-300 text-300 leading-400 text-foreground">
        <p>The four steps read what the forecast needs:</p>
        <ol className="flex list-decimal flex-col gap-200 pl-500">
          {READS.map((read) => (
            <li key={read.step}>
              <strong className="font-semibold">{read.step}.</strong> {read.what}
            </li>
          ))}
        </ol>
        <p className="text-muted-foreground">Until then nothing is forecast: a size or a chart shown now would stand on values nobody measured.</p>
        <DisclaimerNote />
      </div>
    </Card>
  );
}
