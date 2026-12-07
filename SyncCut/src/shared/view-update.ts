import type {Project,ViewState} from './model';

export interface ViewUpdate {
 sequence:number;
 reportVersion:number;
 state:Omit<ViewState,'project'>;
 project:(Omit<Project,'matchRuns'> & {matchRuns?:Project['matchRuns']})|null;
}

export function mergeViewUpdate(previous:ViewState,reportVersion:number,update:ViewUpdate):ViewState|null {
 const project=update.project;
 if(!project)return {...update.state,project:null};
 const reports=project.matchRuns;
 if(!reports&&(previous.project?.id!==project.id||reportVersion!==update.reportVersion))return null;
 return {...update.state,project:{...project,matchRuns:reports??previous.project!.matchRuns}};
}
