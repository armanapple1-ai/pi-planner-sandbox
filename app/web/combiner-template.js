/* Combiner's adapter around the reusable spreadsheet component. */
window.CombinerTemplate = {
  mount(host,{columns,rows,snapshot,onChange}) {
    return window.PlannerSpreadsheet.mount(host,{snapshot:snapshot || window.PlannerSpreadsheet.fromTable(columns,rows,'Template'),onChange});
  }
};
