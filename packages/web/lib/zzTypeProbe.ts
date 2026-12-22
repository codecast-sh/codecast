export function dropsRest<Rest extends unknown[]>(dispatch: (action: string, args: any, ...rest: Rest) => Promise<any>): (action: string, args: any, ...rest: Rest) => Promise<any> {
  return (action, args, patches, result, commandId) => dispatch(action, args, patches, result, commandId);
}
