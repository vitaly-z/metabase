import { useCallback } from "react";
import { t } from "ttag";

import {
  type NumberFormatter,
  useNumberFormatter,
} from "metabase/common/hooks/use-number-formatter";
import { formatRowCount } from "metabase/common/utils/format-row-count";
import { waitUntilNextFramePainted } from "metabase/common/utils/wait-until-next-frame-paints";
import { useTranslateContent } from "metabase/content-translation/hooks";
import { useDispatch, useSelector } from "metabase/redux";
import { addUndo } from "metabase/redux/undo";
import { getTokenFeature } from "metabase/settings";
import { canSavePng, extractRemappedColumns } from "metabase/visualizations";
import { getChartSelector } from "metabase/visualizations/lib/image-exports";
import {
  flattenPivotGroupedData,
  getResultsClipboardContent,
} from "metabase/visualizations/lib/results-clipboard";
import { getChartImageBlob } from "metabase/visualizations/lib/save-chart-image";
import { isPivoted } from "metabase/visualizations/lib/settings/column";
import { getComputedSettingsForSeries } from "metabase/visualizations/lib/settings/visualization";
import { getVisibleTableData } from "metabase/visualizations/lib/visible-table-data";
import type Question from "metabase-lib/v1/Question";
import type { Dataset, RawSeries } from "metabase-types/api";

type CopyMode = "results" | "chart";

const isGridDisplay = (question: Question) =>
  question.display() === "table" || question.display() === "pivot";

export const getCopyMode = (question: Question): CopyMode =>
  isGridDisplay(question) || !canSavePng(question.display())
    ? "results"
    : "chart";

export const getCopyIneligibleReason = (
  question: Question,
  result: Dataset,
  isPivotResult: boolean,
  pivotedCopyEnabled: boolean,
): string | null => {
  const copiesPivotGrid = question.display() === "pivot" && pivotedCopyEnabled;

  if (copiesPivotGrid && result.data.pivot_rows_truncated != null) {
    return t`This pivot table is truncated and can't be copied`;
  }

  // The pivot grid comes from multiLevelPivot, not table.columns, so the
  // hidden-columns check below doesn't apply to it
  if (getCopyMode(question) !== "results" || copiesPivotGrid) {
    return null;
  }

  // Anything but a table display (a chart, or a pivot copied flat because pivoted
  // copy is off) has no table.columns settings, so it copies through a table card
  const card =
    question.display() === "table"
      ? question.card()
      : question.setDisplay("table").card();
  // Column visibility never reads rows, so this render-path check works on an
  // empty row set instead of remapping every cell of a large result
  const series: RawSeries = [
    { card, data: extractRemappedColumns({ ...result.data, rows: [] }) },
  ];
  const settings = getComputedSettingsForSeries(series);

  // A classic pivot always has at least the prepended normal-column header, so
  // it's always eligible; skip building its (potentially large) row matrix to check
  if (isPivoted(series, settings)) {
    return null;
  }

  const flatSeries: RawSeries = [
    {
      card,
      data: isPivotResult
        ? flattenPivotGroupedData(series[0].data)
        : series[0].data,
    },
  ];
  const { cols } = getVisibleTableData({
    series: flatSeries,
    settings,
    isShowingDetailsOnlyColumns: !isGridDisplay(question),
  });

  return cols.length === 0
    ? t`All columns are hidden, so there's nothing to copy`
    : null;
};

interface UseCopyResultsParams {
  question: Question;
  result: Dataset;
  isPivotResult: boolean;
  pivotedCopyEnabled: boolean;
  ineligibleReason: string | null;
}

export const useCopyResults = ({
  question,
  result,
  isPivotResult,
  pivotedCopyEnabled,
  ineligibleReason,
}: UseCopyResultsParams) => {
  const dispatch = useDispatch();
  const translate = useTranslateContent();
  const formatNumber = useNumberFormatter();
  const isWhitelabeled = useSelector((state) =>
    getTokenFeature(state, "whitelabel"),
  );

  return useCallback(async (): Promise<void> => {
    if (ineligibleReason) {
      dispatch(addUndo({ icon: "warning", message: ineligibleReason }));
      return;
    }

    try {
      if (getCopyMode(question) === "chart") {
        await copyChartImage(question, !isWhitelabeled);
        dispatch(addUndo({ message: t`Chart copied to clipboard` }));
        return;
      }

      const copiesPivotGrid =
        question.display() === "pivot" && pivotedCopyEnabled;
      const card =
        question.display() === "table" || copiesPivotGrid
          ? question.card()
          : question.setDisplay("table").card();

      // Safari only accepts a clipboard write started inside the click, so the spinner
      // paints first and the serialized content goes in as a promise
      const content = waitUntilNextFramePainted().then(() =>
        getResultsClipboardContent({
          card,
          data: result.data,
          pivoted: copiesPivotGrid,
          isPivotResult,
          isShowingDetailsOnlyColumns: !isGridDisplay(question),
          translate,
        }),
      );
      await writeResultsToClipboard(content);

      const { rowCount, isPivotGrid } = await content;
      const message = getRowsCopiedMessage({
        rowCount,
        truncatedRowCount:
          result.data.rows_truncated || result.data.pivot_rows_truncated,
        isPivotGrid,
        formatNumber,
      });
      dispatch(addUndo({ message }));
    } catch (error) {
      console.warn("Failed to copy results to the clipboard", error);
      dispatch(
        addUndo({
          icon: "warning",
          message: t`Couldn't copy to clipboard`,
        }),
      );
    }
  }, [
    dispatch,
    question,
    result,
    translate,
    isWhitelabeled,
    isPivotResult,
    pivotedCopyEnabled,
    ineligibleReason,
    formatNumber,
  ]);
};

function getRowsCopiedMessage({
  rowCount,
  truncatedRowCount,
  isPivotGrid,
  formatNumber,
}: {
  rowCount: number;
  truncatedRowCount: number | undefined;
  isPivotGrid: boolean;
  formatNumber: NumberFormatter;
}): string {
  if (!truncatedRowCount) {
    return t`${formatRowCount(rowCount, formatNumber)} copied to clipboard`;
  }
  if (isPivotGrid) {
    const rows = formatRowCount(truncatedRowCount, formatNumber);
    return t`First ${rows} of the pivot table copied to clipboard`;
  }
  const rows = formatRowCount(rowCount, formatNumber);
  return t`First ${rows} copied to clipboard`;
}

function copyChartImage(question: Question, includeBranding: boolean) {
  if (
    typeof ClipboardItem === "undefined" ||
    typeof navigator.clipboard?.write !== "function"
  ) {
    return Promise.reject(
      new Error("Clipboard images are not supported in this browser"),
    );
  }

  const blob = waitUntilNextFramePainted()
    .then(() =>
      getChartImageBlob({
        selector: getChartSelector({ cardId: question.id() }),
        includeBranding,
      }),
    )
    .then((blob) => {
      if (!blob) {
        throw new Error("No chart to copy");
      }
      return blob;
    });

  return navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

// Spreadsheets paste the html flavor as a grid
async function writeResultsToClipboard(
  content: Promise<{ text: string; html: string }>,
) {
  if (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  ) {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": content.then(
          ({ text }) => new Blob([text], { type: "text/plain" }),
        ),
        "text/html": content.then(
          ({ html }) => new Blob([html], { type: "text/html" }),
        ),
      }),
    ]);
  } else {
    const { text } = await content;
    await navigator.clipboard.writeText(text);
  }
}
