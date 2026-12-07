import React,{useSyncExternalStore} from 'react';
import {formatTime} from '../shared/model';
import type {TimeClock} from './transport';
export function useTime(clock:TimeClock){return useSyncExternalStore(clock.subscribe,clock.get)}
export function TimeReadout({clock}:{clock:TimeClock}){return <time>{formatTime(useTime(clock))}</time>}
